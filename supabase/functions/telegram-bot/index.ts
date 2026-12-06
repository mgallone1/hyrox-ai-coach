// Supabase Edge Function: telegram-bot
// Cloud Serverless H24 su Supabase alimentato da Google Gemini 3.5 Flash (1500 req/die)
// Dotato di SKILL CLINICHE E METRICHE AVANZATE:
// - Analisi Vettoriale BIA Akern (BIVA, ICW/ECW, Na/K ratio, PhA dinamico)
// - Telemetria Hyrox & Gestione Lattato (Cardio Z2/Z4, cadenza 175-180 spm, watt ergometri)
// - Training Load & Readiness (CTL fitness, ATL fatica, TSB freschezza)
// - Precisione nutrizionale (glicogeno, turnover proteico, idratazione attiva)

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

// ==============================================================================
// CONFIGURAZIONE VARIABILI D'AMBIENTE (SICUREZZA: ZERO CREDENZIALI HARDCODATE)
// ==============================================================================
function requireEnv(name: string): string {
  const val = Deno.env.get(name);
  if (!val || !val.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

const TELEGRAM_TOKEN = requireEnv("TELEGRAM_BOT_TOKEN");
const SUPABASE_URL = requireEnv("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
const GEMINI_API_KEY = requireEnv("GEMINI_API_KEY");

// Credenziali opzionali telemetria smartwatch
const INTERVALS_KEY = Deno.env.get("INTERVALS_API_KEY") || "";
const ATHLETE_ID = Deno.env.get("INTERVALS_ATHLETE_ID") || "";

// Dati anagrafici atleta (configurabili da variabili d'ambiente)
const ATHLETE_NAME = Deno.env.get("ATHLETE_NAME") || "Atleta";
const ATHLETE_AGE = Deno.env.get("ATHLETE_AGE") || "30";
const ATHLETE_HEIGHT = Deno.env.get("ATHLETE_HEIGHT") || "180";
const ATHLETE_TARGET = Deno.env.get("ATHLETE_TARGET") || "Hyrox Preparation";
const ATHLETE_FIRST = ATHLETE_NAME.split(" ")[0];
// Profilo clinico/sportivo libero (infortuni, anamnesi, target di passo...). Resta nei Secrets, mai nel codice.
const ATHLETE_PROFILE = Deno.env.get("ATHLETE_PROFILE") || "Nessun profilo clinico configurato.";
const ATHLETE_WEIGHT = Deno.env.get("ATHLETE_WEIGHT") || "";
const ATHLETE_THRESHOLD_HR = Deno.env.get("ATHLETE_THRESHOLD_HR") || "";
const RHR_BASELINE = Number(Deno.env.get("ATHLETE_RHR_BASELINE") || "50");
const PROTEIN_TARGET = Deno.env.get("ATHLETE_PROTEIN_TARGET") || "";
const TIMEZONE = Deno.env.get("TIMEZONE") || "Europe/Rome";

// Sicurezza: il bot risponde solo a questa chat e (se configurato) solo a richieste con il secret del webhook
const ALLOWED_CHAT_ID = Number(requireEnv("ALLOWED_CHAT_ID"));
const WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET") || "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") || "";

// Data/ora nel fuso orario configurato (gestisce correttamente l'ora legale)
function zonedParts(d: Date = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, hour: Number(g("hour")), minute: Number(g("minute")) };
}
function todayStr(): string { return zonedParts().date; }
function daysAgoStr(n: number): string { return zonedParts(new Date(Date.now() - n * 86400000)).date; }

// Riconoscimento di dolori/guarigioni nei messaggi dell'atleta (condiviso da memoria e contesto)
const PAIN_RE = /\b(mi fa(nno)? male|ho male|male (al|alla|allo|agli|alle|ai)|mal di|dolore|dolori|fastidio|infortunio|bloccato|strappo|zoppic\w*)\b/i;
const PAIN_NEG_RE = /\b(non|senza|niente|nessun)\b[^.!?]{0,25}\b(male|dolore|fastidio|infortunio)\b/i;
const RECOVERED_RE = /schiena passat|non mi fa pi[u\u00f9] male|dolore passat|mal di testa (\u00e8 |e' )?passat|mi \u00e8 passat|e' passat|\u00e8 passat[oa] (il|la|lo)? ?(dolore|male|mal di testa|fastidio)|schiena a posto|sto bene con la schiena|non ho pi[u\u00f9] (dolore|male|mal di testa|fastidio)|sono guarit/i;

// Modelli preferiti in ordine; si possono cambiare senza redeploy con il secret GEMINI_MODELS (nomi separati da virgola).
// Prima di ogni uso vengono filtrati con l'elenco reale dei modelli del tuo account (models.list).
const GEMINI_PREFERRED = (Deno.env.get("GEMINI_MODELS") || "gemini-3-flash-preview,gemini-3.1-flash-lite,gemini-3.8-flash")
  .split(",").map((x) => x.trim()).filter(Boolean);

// Limiti di tempo per le chiamate a Gemini (sovrascrivibili con i secret GEMINI_TIMEOUT_MS e GEMINI_DEADLINE_MS):
// - GEMINI_TIMEOUT_MS: attesa massima per UNA chiamata (x1.6 con ragionamento, x1.8 con foto/audio/PDF)
// - GEMINI_DEADLINE_MS: tempo totale massimo per una risposta, provando più modelli
const GEMINI_TIMEOUT_MS = Number(Deno.env.get("GEMINI_TIMEOUT_MS") || "25000");
const GEMINI_DEADLINE_MS = Number(Deno.env.get("GEMINI_DEADLINE_MS") || "110000");

let modelCache: { at: number; names: string[] } | null = null;

async function getAvailableModels(): Promise<string[]> {
  if (modelCache && Date.now() - modelCache.at < 6 * 3600 * 1000) return modelCache.names;
  try {
    const names: string[] = [];
    let pageToken = "";
    for (let i = 0; i < 5; i++) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100${pageToken ? `&pageToken=${pageToken}` : ""}`;
      const res = await fetch(url, { headers: { "x-goog-api-key": GEMINI_API_KEY }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) { console.error("ListModels returned", res.status); break; }
      const data = await res.json();
      for (const m of data.models || []) {
        if ((m.supportedGenerationMethods || []).includes("generateContent")) {
          names.push(String(m.name).replace(/^models\//, ""));
        }
      }
      pageToken = data.nextPageToken || "";
      if (!pageToken) break;
    }
    if (names.length > 0) modelCache = { at: Date.now(), names };
    return names;
  } catch (e) {
    console.error("ListModels error", e);
    return [];
  }
}

// I modelli preferiti che esistono davvero; se nessuno esiste, i Flash più recenti disponibili; se l'elenco non è raggiungibile, i preferiti così come sono.
async function resolveModels(): Promise<string[]> {
  const available = await getAvailableModels();
  if (available.length === 0) return GEMINI_PREFERRED;
  const ok = GEMINI_PREFERRED.filter((m) => available.includes(m));
  if (ok.length > 0) return ok;
  const auto = available
    .filter((n) => /flash/i.test(n) && !/(image|tts|live|audio|embedding|robotics|computer|learnlm)/i.test(n))
    .sort().reverse();
  return auto.length > 0 ? auto.slice(0, 3) : GEMINI_PREFERRED;
}

// Prova reale dei modelli: invia una domanda di una riga a ciascun modello e riporta stato, tempo ed errori.
// Serve a sapere quali modelli rispondono DAVVERO sul tuo account (non basta che siano elencati).
async function testModels(requested?: string[]) {
  const available = await getAvailableModels();
  const skip = /(image|tts|live|audio|embedding|robotics|computer|transcribe|lyria|antigravity|deep-research|customtools|nano-banana|omni)/i;
  const candidates = (requested && requested.length > 0
    ? requested
    : available.filter((n) => /^(gemini|gemma)/i.test(n) && !skip.test(n))
  ).slice(0, 16);

  const probe = async (model: string, budget: number | null) => {
    const t0 = Date.now();
    try {
      const gc: any = { temperature: 0, maxOutputTokens: 512 + (budget || 0) };
      if (budget !== null) gc.thinkingConfig = { thinkingBudget: budget };
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ parts: [{ text: "Rispondi solo con la parola: ok" }] }], generationConfig: gc }),
        signal: AbortSignal.timeout(20000)
      });
      const ms = Date.now() - t0;
      if (res.ok) {
        const d = await res.json();
        const text = (d.candidates?.[0]?.content?.parts || [])
          .filter((p: any) => !p.thought && typeof p.text === "string").map((p: any) => p.text).join("").trim();
        return { ok: text.length > 0, status: 200, ms, sample: text.slice(0, 20) };
      }
      const error = (await res.text()).replace(/\s+/g, " ").slice(0, 160);
      return { ok: false, status: res.status, ms, error };
    } catch (e) {
      return { ok: false, status: 0, ms: Date.now() - t0, error: String(e).slice(0, 120) };
    }
  };

  return await Promise.all(candidates.map(async (model) => {
    const plain = await probe(model, null);          // senza configurazione di ragionamento
    const thinking = plain.ok ? await probe(model, 512) : null; // con budget di ragionamento
    return { model, plain, thinking };
  }));
}

function cleanFormatting(t: string): string {
  if (!t) return "";
  return t.replaceAll("**", "").replaceAll("*", "").trim();
}

async function sendTelegram(chatId: number, text: string) {
  const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text })
  });
}

async function sendTelegramPhoto(chatId: number, photoUrl: string, caption: string) {
  const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendPhoto`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, photo: photoUrl, caption: caption })
  });
}

async function sendTelegramVoice(chatId: number, text: string) {
  try {
    // Generiamo l'audio vocale in italiano usando le API text-to-speech
    // Troncamento a 200 caratteri per messaggi vocali rapidi da coach
    const shortText = text.slice(0, 300).replace(/[^\w\sàèéìòù,.]/gi, '');
    const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(shortText)}&tl=it&client=tw-ob`;
    const res = await fetch(ttsUrl);
    if (res.ok) {
      const audioBlob = await res.blob();
      const formData = new FormData();
      formData.append("chat_id", chatId.toString());
      formData.append("voice", audioBlob, "coach_voice.mp3");
      await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendVoice`, {
        method: "POST",
        body: formData
      });
    }
  } catch (e) {
    console.error("TTS voice error", e);
  }
}

async function isVoiceEnabled(): Promise<boolean> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/coach_memory?category=eq.impostazioni&fact=like.*VOCE_ATTIVA*`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      return data && data.length > 0;
    }
  } catch (e) {
    console.error("Voice check error", e);
  }
  return false;
}

async function generateBiaChartUrl(): Promise<string> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bia_records?select=exam_date,weight_kg,bcm_kg,phase_angle,fm_kg&order=exam_date.asc`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const records = await res.json();
      if (records && records.length > 0) {
        const labels = records.map((r: any) => r.exam_date.substring(5)); // 'MM-DD'
        const bcmData = records.map((r: any) => r.bcm_kg);
        const phaData = records.map((r: any) => r.phase_angle);
        const weightData = records.map((r: any) => r.weight_kg);

        const chartConfig = {
          type: 'line',
          data: {
            labels: labels,
            datasets: [
              {
                label: 'BCM Massa Cellulare (kg)',
                data: bcmData,
                borderColor: '#22c55e',
                backgroundColor: 'rgba(34, 197, 94, 0.1)',
                fill: false,
                yAxisID: 'y'
              },
              {
                label: 'PhA Angolo di Fase (°)',
                data: phaData,
                borderColor: '#3b82f6',
                backgroundColor: 'rgba(59, 130, 246, 0.1)',
                fill: false,
                yAxisID: 'y1'
              },
              {
                label: 'Peso Totale (kg)',
                data: weightData,
                borderColor: '#eab308',
                borderDash: [5, 5],
                fill: false,
                yAxisID: 'y'
              }
            ]
          },
          options: {
            title: {
              display: true,
              text: `Evoluzione Composizione Corporea Akern BIA (${ATHLETE_NAME})`
            },
            scales: {
              yAxes: [
                { id: 'y', position: 'left', scaleLabel: { display: true, labelString: 'Kg' } },
                { id: 'y1', position: 'right', scaleLabel: { display: true, labelString: 'Gradi (°)' }, gridLines: { drawOnChartArea: false } }
              ]
            }
          }
        };

        return `https://quickchart.io/chart?c=${encodeURIComponent(JSON.stringify(chartConfig))}&w=600&h=350&bkg=white`;
      }
    }
  } catch (e) {
    console.error("Chart gen error", e);
  }
  return "";
}

// Prenota una riga in modo atomico (unique + ignore-duplicates): true solo per il primo chiamante.
async function claimRow(table: string, row: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=ignore-duplicates,return=representation"
      },
      body: JSON.stringify(row)
    });
    if (!res.ok) { console.error("claimRow", table, res.status, await res.text()); return false; }
    const data = await res.json();
    return Array.isArray(data) && data.length > 0;
  } catch (e) {
    console.error("claimRow error", e);
    return false;
  }
}

async function getLastMessageTime(chatId: number): Promise<Date | null> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/chat_messages?chat_id=eq.${chatId}&order=created_at.desc&limit=1`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.length > 0) {
        return new Date(data[0].created_at);
      }
    }
  } catch (e) {
    console.error("Last message fetch error", e);
  }
  return null;
}

async function getRecentChatHistory(chatId: number, daysBack: number = 30, maxMessages: number = 60): Promise<string> {
  try {
    const sinceDate = new Date(Date.now() - daysBack * 86400000).toISOString();
    const res = await fetch(`${SUPABASE_URL}/rest/v1/chat_messages?chat_id=eq.${chatId}&created_at=gte.${sinceDate}&order=created_at.desc&limit=${maxMessages}`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.length > 0) {
        // Invertiamo l'ordine cronologico (dal più vecchio al più recente)
        const reversed = data.reverse();
        return reversed.map((m: any) => {
          const d = new Date(m.created_at);
          const dateStr = `${d.getDate().toString().padStart(2, '0')}/${(d.getMonth() + 1).toString().padStart(2, '0')} ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
          const speaker = m.role === 'user' ? ATHLETE_FIRST : 'Coach';
          return `[${dateStr}] ${speaker}: ${m.content}`;
        }).join("\n\n");
      }
    }
  } catch (e) {
    console.error("Recent chat fetch error", e);
  }
  return "";
}

async function recordChatMessage(chatId: number, role: string, content: string) {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/chat_messages`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ chat_id: chatId, role: role, content: content })
    });
  } catch (e) {
    console.error("Record chat error", e);
  }
}

async function getSupabaseMemory(): Promise<string> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/coach_memory?select=category,fact,updated_at&order=importance.desc`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      // I sintomi segnalati (categoria 'infortuni') valgono solo per SYMPTOM_TTL_DAYS giorni: dopo si considerano risolti.
      // Lo storico clinico (infortuni_storici) resta sempre. Le impostazioni interne non vanno nel prompt.
      const SYMPTOM_TTL_DAYS = 14;
      return data
        .filter((d: any) => d.category !== "impostazioni")
        .filter((d: any) => d.category !== "infortuni" || (Date.now() - new Date(d.updated_at).getTime()) < SYMPTOM_TTL_DAYS * 86400000)
        .map((d: any) => {
          const when = d.category === "infortuni"
            ? `, segnalato il ${new Date(d.updated_at).toLocaleDateString("it-IT", { timeZone: TIMEZONE, day: "2-digit", month: "2-digit" })}`
            : "";
          return `- [${d.category.toUpperCase()}${when}]: ${d.fact}`;
        }).join("\n");
    }
  } catch (e) {
    console.error("Memory fetch error", e);
  }
  return "";
}

async function getSupabaseBia(): Promise<string> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bia_records?select=*&order=exam_date.desc&limit=5`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      return data.map((b: any) => `- Esame ${b.exam_date}: Peso ${b.weight_kg}kg, PhA ${b.phase_angle}°, BCM ${b.bcm_kg}kg, Grasso ${b.fm_kg}kg (${b.fm_percent}%), Acqua ${b.tbw_liters}L, ECW ${b.ecw_liters || 'N/D'}L, Rz ${b.rz_ohm || 'N/D'}Ω, Xc ${b.xc_ohm || 'N/D'}Ω`).join("\n");
    }
  } catch (e) {
    console.error("BIA fetch error", e);
  }
  return "";
}

async function getRecentStrengthWorkouts(): Promise<string> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/strength_workouts?select=*&order=workout_date.desc,created_at.desc&limit=15`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const records = await res.json();
      if (records && records.length > 0) {
        return "ULTIMI CARICHI REGISTRATI IN PALESTRA:\n" + records.map((r: any) =>
          `- ${r.workout_date} [${r.exercise_name}]: ${r.sets}x${r.reps} con ${r.weight_kg} kg ${r.rpe ? `(RPE ${r.rpe})` : ''} ${r.notes ? `- Note: ${r.notes}` : ''}`
        ).join("\n");
      }
    }
  } catch (e) {
    console.error("Strength fetch error", e);
  }
  return "Nessun carico di forza/volume ancora registrato.";
}

async function getIntervalsRecent(): Promise<string> {
  try {
    const authHeader = "Basic " + btoa("API_KEY:" + INTERVALS_KEY);
    const today = todayStr();
    const past = daysAgoStr(7);
    
    // 1. Wellness (Sonno, FC riposo, fitness/fatica)
    let wellnessText = "";
    const res = await fetch(`https://intervals.icu/api/v1/athlete/${ATHLETE_ID}/wellness?oldest=${past}&newest=${today}`, {
      headers: { Authorization: authHeader, "User-Agent": "HyroxCoachBot/1.0" }
    });
    if (res.ok) {
      const wList = await res.json();
      if (wList && wList.length > 0) {
        const last = wList[wList.length - 1];
        const sleepHours = Math.floor((last.sleepSecs || 0) / 3600);
        const sleepMins = Math.floor(((last.sleepSecs || 0) % 3600) / 60);
        const ctl = Math.round(last.ctl || 0);
        const atl = Math.round(last.atl || 0);
        const tsb = ctl - atl;
        const acwr = ctl > 0 ? (last.atl / last.ctl).toFixed(2) : "1.00";
        let acwrLabel = "Sweet Spot (ottimale)";
        const acwrNum = parseFloat(acwr);
        if (acwrNum < 0.8) acwrLabel = "Sotto-carico (fresco)";
        else if (acwrNum > 1.5) acwrLabel = "Danger Zone (rischio sovrallenamento)";
        else if (acwrNum > 1.3) acwrLabel = "Zona Attenzione (carico elevato)";

        wellnessText = `Fisiologia e Sonno (${last.id}): Sonno ${sleepHours}h ${sleepMins}m, FC riposo ${last.restingHR || 'N/D'} bpm | Fitness (CTL) ${ctl}, Fatica (ATL) ${atl}, Freschezza (TSB) ${tsb > 0 ? '+' : ''}${tsb} | Indice ACWR: ${acwr} [${acwrLabel}]`;
      }
    }

    // 2. Allenamenti sincronizzati da Intervals.icu con Telemetria Dettagliata
    let workoutText = "";
    const actRes = await fetch(`https://intervals.icu/api/v1/athlete/${ATHLETE_ID}/activities?oldest=${past}&newest=${today}`, {
      headers: { Authorization: authHeader, "User-Agent": "HyroxCoachBot/1.0" }
    });
    if (actRes.ok) {
      const actList = await actRes.json();
      if (actList && actList.length > 0) {
        // Ordiniamo dal più recente al più vecchio
        const sortedActs = actList.slice().sort((a: any, b: any) => 
          new Date(b.start_date_local || b.start_date).getTime() - new Date(a.start_date_local || a.start_date).getTime()
        );
        const actLines: string[] = [];
        for (const act of sortedActs.slice(0, 5)) {
          const dateStr = (act.start_date_local || act.start_date || "").replace('T', ' ').substring(0, 16);
          const movingMins = Math.floor((act.moving_time || 0) / 60);
          const movingSecs = (act.moving_time || 0) % 60;
          
          // Distanza e Passo
          let distPace = "";
          if (act.distance) {
            const km = (act.distance / 1000).toFixed(2);
            let paceStr = "";
            if (act.moving_time) {
              const paceSecKm = act.moving_time / (act.distance / 1000);
              const pMin = Math.floor(paceSecKm / 60);
              const pSec = Math.floor(paceSecKm % 60);
              paceStr = ` @ ${pMin}:${pSec < 10 ? '0' : ''}${pSec}/km`;
            }
            distPace = `, ${km} km${paceStr}`;
          }

          // Cadenza (gestione cadenza per gamba o totale spm)
          let cadenceStr = "";
          if (act.average_cadence) {
            let spm = Math.round(act.average_cadence);
            if (spm < 110) spm = spm * 2; // se Intervals riporta un solo piede, raddoppia a totale SPM
            cadenceStr = `, Cadenza ${spm} spm`;
          }

          // Cardio e Zone FC (Z1: Z2: Z3: Z4: Z5 in minuti)
          let hrStr = "";
          if (act.average_heartrate) {
            hrStr = `, FC media ${act.average_heartrate} bpm (max ${act.max_heartrate || 'N/D'})`;
          }

          let zoneStr = "";
          if (act.icu_hr_zone_times && Array.isArray(act.icu_hr_zone_times)) {
            const zMins = act.icu_hr_zone_times.map((sec: number) => Math.round(sec / 60));
            // zMins: [Z1, Z2, Z3, Z4, Z5, ...]
            const activeZones = [];
            if (zMins[0]) activeZones.push(`Z1:${zMins[0]}m`);
            if (zMins[1]) activeZones.push(`Z2:${zMins[1]}m`);
            if (zMins[2]) activeZones.push(`Z3:${zMins[2]}m`);
            if (zMins[3]) activeZones.push(`Z4:${zMins[3]}m`);
            if (zMins[4]) activeZones.push(`Z5:${zMins[4]}m`);
            if (activeZones.length > 0) {
              zoneStr = ` [Zone: ${activeZones.join(' ')}]`;
            }
          }

          // Dislivello
          let elevStr = "";
          if (act.total_elevation_gain && act.total_elevation_gain > 5) {
            elevStr = `, D+ ${Math.round(act.total_elevation_gain)}m`;
          }

          // Carico & Intensità
          const load = act.icu_training_load ? `Load ${Math.round(act.icu_training_load)}` : "";
          const intensity = act.icu_intensity ? `Intensità ${Math.round(act.icu_intensity)}%` : "";
          const cal = act.calories ? `${act.calories} kcal` : "";
          const metaList = [load, intensity, cal].filter(Boolean).join(', ');
          const metaStr = metaList ? ` (${metaList})` : "";

          // Frazioni / Laps (se presenti)
          let lapsStr = "";
          if (act.interval_summary && Array.isArray(act.interval_summary) && act.interval_summary.length > 0) {
            lapsStr = `\n  Frazioni: ${act.interval_summary.slice(0, 4).join(', ')}`;
          }

          actLines.push(`- [${dateStr}] ${act.name || act.type}: ${movingMins}m ${movingSecs}s${distPace}${cadenceStr}${hrStr}${zoneStr}${elevStr}${metaStr}${lapsStr}`);
        }
        workoutText = `SESSIONI SINCRONIZZATE RECENTI (Telemetria avanzata Intervals.icu):\n${actLines.join("\n")}`;
      } else {
        workoutText = "Nessun allenamento sincronizzato negli ultimi 7 giorni.";
      }
    }

    return `${wellnessText}\n${workoutText}`.trim();
  } catch (e) {
    console.error("Intervals fetch error", e);
  }
  return "";
}

async function getTodayMacroSummary(): Promise<string> {
  try {
    const today = todayStr();
    const res = await fetch(`${SUPABASE_URL}/rest/v1/daily_meals?meal_date=eq.${today}&select=*`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (res.ok) {
      const meals = await res.json();
      if (meals && meals.length > 0) {
        let totCal = 0, totCarbs = 0, totPro = 0, totFat = 0;
        const listStr = meals.map((m: any) => {
          totCal += m.calories || 0;
          totCarbs += m.carbs_g || 0;
          totPro += m.protein_g || 0;
          totFat += m.fat_g || 0;
          return `- ${m.meal_name || 'Pasto'}: ${m.calories || 0} kcal (Carbo ${m.carbs_g || 0}g, Pro ${m.protein_g || 0}g, Grassi ${m.fat_g || 0}g)`;
        }).join("\n");
        return `PASTI REGISTRATI OGGI:\n${listStr}\nTOTALE GIORNALIERO: ${totCal} kcal, Carboidrati: ${totCarbs}g, Proteine: ${totPro}g${PROTEIN_TARGET ? ` (target ${PROTEIN_TARGET})` : ""}, Grassi: ${totFat}g`;
      }
    }
  } catch (e) {
    console.error("Macro summary fetch error", e);
  }
  return "Nessun pasto ancora registrato oggi.";
}

// thinking: budget di ragionamento in token (0 = risposta veloce senza ragionare).
// Se un modello rifiuta la configurazione (HTTP 400) si riprova senza thinkingConfig, poi si passa al modello successivo.
async function callGemini(systemPrompt: string, parts: any[], thinking = 0): Promise<string> {
  const startedAt = Date.now();
  const models = await resolveModels();
  const attempts: (number | null)[] = [thinking > 0 ? thinking : 0, null];
  const hasMedia = parts.some((p: any) => p && p.inlineData);
  const perCallMs = Math.round(GEMINI_TIMEOUT_MS * (hasMedia ? 1.8 : thinking > 0 ? 1.6 : 1));
  for (const m of models) {
    for (const budget of attempts) {
      const remaining = GEMINI_DEADLINE_MS - (Date.now() - startedAt);
      if (remaining < Math.min(2000, GEMINI_DEADLINE_MS / 4)) {
        console.error("Gemini deadline reached, giving up");
        return "C'è stato un rallentamento momentaneo, riprova tra 3 secondi!";
      }
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`;
        const generationConfig: any = {
          temperature: 0.3,
          maxOutputTokens: 3000 + (budget && budget > 0 ? budget : 0)
        };
        if (budget !== null) generationConfig.thinkingConfig = { thinkingBudget: budget };
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ parts: parts }],
            generationConfig
          }),
          signal: AbortSignal.timeout(Math.min(perCallMs, remaining))
        });
        if (res.ok) {
          const data = await res.json();
          const text = (data.candidates?.[0]?.content?.parts || [])
            .filter((p: any) => !p.thought && typeof p.text === "string")
            .map((p: any) => p.text)
            .join("");
          if (text && text.trim().length > 0) {
            return cleanFormatting(text);
          }
          break; // risposta vuota: prossimo modello
        }
        const errText = await res.text();
        console.error(`Gemini model ${m} (thinking=${budget}) returned`, res.status, errText);
        if (res.status !== 400) break; // errore non di configurazione: prossimo modello
      } catch (e) {
        const timedOut = e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
        console.error(timedOut ? `Gemini model ${m} timed out after ${perCallMs}ms` : `Gemini model ${m} failed`, timedOut ? "" : e);
        break; // timeout o errore di rete: prossimo modello
      }
    }
  }
  return "C'è stato un rallentamento momentaneo, riprova tra 3 secondi!";
}

// Dati nuovi (sonno, allenamenti) da integrare in una conversazione già in corso.
// text: contesto da passare a Gemini; commit(): da chiamare DOPO aver risposto, segna i dati come consegnati.
type Fresh = { text: string; commit: () => Promise<void> } | null;

const ACTIVE_CONVERSATION_MIN = 45;

async function isConversationActive(chatId: number): Promise<boolean> {
  const last = await getLastMessageTime(chatId);
  return !!last && (Date.now() - last.getTime()) < ACTIVE_CONVERSATION_MIN * 60000;
}

// inline=true: restituisce i dati da integrare nella risposta (nessun messaggio separato).
// inline=false (cron): invia un debriefing a parte, ma solo se non si sta già chiacchierando.
async function checkAndSendWorkoutSummary(chatId: number, inline = false): Promise<Fresh> {
  try {
    const authHeader = "Basic " + btoa("API_KEY:" + INTERVALS_KEY);
    const today = todayStr();
    const past = daysAgoStr(2);

    if (!inline && await isConversationActive(chatId)) return null;

    const actRes = await fetch(`https://intervals.icu/api/v1/athlete/${ATHLETE_ID}/activities?oldest=${past}&newest=${today}`, {
      headers: { Authorization: authHeader, "User-Agent": "HyroxCoachBot/1.0" }
    });
    if (!actRes.ok) return null;

    const actList = await actRes.json();
    if (!actList || actList.length === 0) return null;

    // Filtriamo gli allenamenti delle ultime 6 ore
    const recentActs = actList.filter((a: any) => {
      const actTime = new Date(a.start_date_local).getTime();
      return (Date.now() - actTime) < 6 * 3600 * 1000;
    });
    if (recentActs.length === 0) return null;

    // Attività già consegnate
    const procRes = await fetch(`${SUPABASE_URL}/rest/v1/processed_activities?select=id`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    const processedIds = new Set<string>();
    if (procRes.ok) {
      const data = await procRes.json();
      data.forEach((p: any) => processedIds.add(p.id));
    }
    const candidates = recentActs.filter((a: any) => !processedIds.has(String(a.id)));
    if (candidates.length === 0) return null;

    const claimAll = async (): Promise<any[]> => {
      const mine: any[] = [];
      for (const a of candidates) {
        if (await claimRow("processed_activities", { id: String(a.id) })) mine.push(a);
      }
      return mine;
    };

    const describe = (list: any[]) => {
      let totalMovingSecs = 0, totalCalories = 0, maxHrEver = 0;
      const detailsList: string[] = [];
      for (const act of list) {
        totalMovingSecs += (act.moving_time || 0);
        totalCalories += (act.calories || 0);
        if (act.max_heartrate && act.max_heartrate > maxHrEver) maxHrEver = act.max_heartrate;
        const movingMins = Math.floor((act.moving_time || 0) / 60);
        const movingSecs = (act.moving_time || 0) % 60;
        const distKm = act.distance ? `${(act.distance / 1000).toFixed(2)} km` : "N/D";
        detailsList.push(`- ${act.name || act.type} (iniziato alle ${act.start_date_local?.substring(11, 16)}): Durata ${movingMins}m ${movingSecs}s, Distanza ${distKm}, FC media ${act.average_heartrate || 'N/D'} bpm (max ${act.max_heartrate || 'N/D'} bpm), Calorie ${act.calories || 0} kcal.`);
      }
      return `${detailsList.join("\n")}\nTOTALE COMBINATO: Durata ${Math.floor(totalMovingSecs / 60)} minuti, Calorie ${totalCalories} kcal, FC max ${maxHrEver} bpm.`;
    };

    if (inline) {
      return {
        text: `ALLENAMENTO APPENA SINCRONIZZATO dallo smartwatch (${candidates.length} blocchi):\n${describe(candidates)}`,
        commit: async () => { await claimAll(); }
      };
    }

    const unnotified = await claimAll();
    if (unnotified.length === 0) return null;

    const ctx = await getCoachContext(chatId);
    const summaryPrompt = `${ATHLETE_FIRST} ha appena terminato la sessione di allenamento con il suo smartwatch Huawei Watch GT 6 (sincronizzato su Intervals.icu).
ALLENAMENTI SVOLTI NELLA STESSA SESSIONE (${unnotified.length} blocchi combinati):
${describe(unnotified)}

${ctx}

Compito da Coach e Nutrizionista Sportivo:
0. Tieni conto del contesto sopra (dolori o fastidi, gare recenti): se ci sono, il consiglio per i prossimi giorni deve essere di scarico e prudenza.
1. Fai un debriefing unico, combinato e integrato della sessione appena conclusa (se ci sono 2 o più blocchi come palestra + HIIT, commenta come hanno interagito).
2. Valuta il dispendio energetico e la risposta cardiaca (frequenza media/picco rispetto alla soglia anaerobica).
3. Dai indicazioni immediate per il POST-WORKOUT di stasera:
   - Idratazione da reintegrare.
   - Timing e quantità di proteine (target ~40-50g a cena) e carboidrati per ripristinare il glicogeno.
   - Assunzione dei 5g di creatina se non ancora presi.
   - De-compressione lombare e scarico articolare post-allenamento.
4. Tono sobrio, diretto, incisivo. Zero asterischi (* o **), zero tabelle ASCII. Massimo 8-10 righe.`;

    const summaryText = await callGemini(buildSystemPrompt("Nessun saluto: vai dritto al debriefing."), [{ text: summaryPrompt }], 1024);
    await sendTelegram(chatId, `Debriefing Post-Allenamento:\n\n${summaryText}`);
    await recordChatMessage(chatId, "assistant", `[Debriefing Post-Allenamento Combinato]: ${summaryText}`);
  } catch (e) {
    console.error("Workout summary error", e);
  }
  return null;
}

async function checkAndSendMorningBriefing(chatId: number, inline = false): Promise<Fresh> {
  try {
    const today = todayStr();

    // Già consegnato oggi?
    const checkRes = await fetch(`${SUPABASE_URL}/rest/v1/morning_briefings?briefing_date=eq.${today}&select=id`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });
    if (checkRes.ok) {
      const data = await checkRes.json();
      if (data && data.length > 0) return null;
    }

    if (!inline && await isConversationActive(chatId)) return null;

    const authHeader = "Basic " + btoa("API_KEY:" + INTERVALS_KEY);
    const past = daysAgoStr(3);
    const res = await fetch(`https://intervals.icu/api/v1/athlete/${ATHLETE_ID}/wellness?oldest=${past}&newest=${today}`, {
      headers: { Authorization: authHeader, "User-Agent": "HyroxCoachBot/1.0" }
    });
    if (!res.ok) return null;
    const wList = await res.json();
    if (!wList || wList.length === 0) return null;

    const todayWellness = wList.find((w: any) => w.id === today);
    // Il sonno di oggi è stato sincronizzato (almeno 3 ore registrate)
    if (!todayWellness || (todayWellness.sleepSecs || 0) <= 10800) return null;

    const sleepHours = Math.floor((todayWellness.sleepSecs || 0) / 3600);
    const sleepMins = Math.floor(((todayWellness.sleepSecs || 0) % 3600) / 60);
    const score = Math.round(todayWellness.sleepScore || 0);
    const rhr = todayWellness.restingHR || RHR_BASELINE;
    const ctl = Math.round(todayWellness.ctl || 0);
    const atl = Math.round(todayWellness.atl || 0);

    let overtrainingAlert = "";
    if (rhr >= RHR_BASELINE + 4 || (score > 0 && score < 65)) {
      overtrainingAlert = "\nALERT RECUPERO: la frequenza cardiaca a riposo è elevata (+3-4 bpm sopra baseline) o il sonno non è stato profondo. Sistema nervoso simpatico ancora attivo: oggi prediligi volume aerobico Z2 leggero o riposo, evitando massimali o intensità anaerobica.";
    }

    const dataBlock = `- Sonno registrato: ${sleepHours} ore e ${sleepMins} minuti${score > 0 ? ` (Punteggio qualità ${score})` : ' (punteggio in sincronizzazione)'}
- FC a riposo: ${rhr} bpm (baseline tipica ${RHR_BASELINE - 2}-${RHR_BASELINE} bpm)
- Carico Fitness (CTL): ${ctl}, Fatica acuta (ATL): ${atl}${overtrainingAlert}`;

    if (inline) {
      return {
        text: `DATI DI RECUPERO APPENA SINCRONIZZATI (notte appena trascorsa):\n${dataBlock}`,
        commit: async () => {
          await claimRow("morning_briefings", { briefing_date: today, sleep_score: score, resting_hr: rhr, content: "[integrato nella conversazione]" });
        }
      };
    }

    const ctx = await getCoachContext(chatId);
    const prompt = `L'orologio Huawei Watch GT 6 ha rilevato il risveglio di ${ATHLETE_FIRST}:
${dataBlock}

${ctx}

Genera il Morning Briefing del risveglio per ${ATHLETE_FIRST}:
1. Inizia con UN SOLO breve buongiorno. Poi una valutazione sintetica del recupero notturno (ore di sonno, FC a riposo). Non dare punteggio zero se le ore di sonno sono normali (oltre 6 ore).
2. Indicazione pratica per la giornata COERENTE CON IL CONTESTO SOPRA: se ci sono una gara o sessione impegnativa nelle ultime 72 ore, oppure un dolore o fastidio non risolto, di' chiaramente di stare calmo, scaricare o fare recupero attivo (non di spingere), anche se sonno e FC sono ottimi, e se serve ricorda di farlo controllare. Solo se non c'è nulla di tutto questo puoi proporre carichi normali.
3. Idratazione (target 4L) e creatina solo se coerenti. Tono sobrio e diretto, massimo 6-8 righe. Zero asterischi (* o **) e zero tabelle.`;

    if (!(await claimRow("morning_briefings", { briefing_date: today, sleep_score: score, resting_hr: rhr, content: "" }))) return null;
    const briefingText = await callGemini(buildSystemPrompt("Inizia con un solo breve buongiorno, poi vai al punto."), [{ text: prompt }], 1024);

    await sendTelegram(chatId, briefingText);

    await fetch(`${SUPABASE_URL}/rest/v1/morning_briefings?briefing_date=eq.${today}`, {
      method: "PATCH",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ content: briefingText })
    });

    await recordChatMessage(chatId, "assistant", `[Morning Briefing Automatico]: ${briefingText}`);
  } catch (e) {
    console.error("Morning briefing error", e);
  }
  return null;
}

// Sessioni impegnative delle ultime 72 ore (gara, allenamenti lunghi o ad alto carico)
async function getHardSessionNote(): Promise<string> {
  try {
    if (!INTERVALS_KEY) return "";
    const authHeader = "Basic " + btoa("API_KEY:" + INTERVALS_KEY);
    const res = await fetch(`https://intervals.icu/api/v1/athlete/${ATHLETE_ID}/activities?oldest=${daysAgoStr(3)}&newest=${todayStr()}`, {
      headers: { Authorization: authHeader, "User-Agent": "HyroxCoachBot/1.0" }
    });
    if (!res.ok) return "";
    const list = await res.json();
    const hard = (list || []).filter((a: any) =>
      (a.moving_time || 0) >= 3600 || (a.icu_training_load || 0) >= 100 || /hyrox|gara|race/i.test(a.name || "")
    );
    if (hard.length === 0) return "";
    return hard.map((a: any) => {
      const d = String(a.start_date_local || "");
      return `- ${a.name || a.type} il ${d.slice(0, 10)} alle ${d.slice(11, 16)}: ${Math.floor((a.moving_time || 0) / 60)} min${a.icu_training_load ? `, Load ${Math.round(a.icu_training_load)}` : ""}`;
    }).join("\n");
  } catch (e) {
    console.error("Hard session note error", e);
    return "";
  }
}

// Dolori/fastidi che l'atleta ha riferito nelle ultime 72 ore e non ha detto di aver risolto
async function getRecentPainReports(chatId: number): Promise<string> {
  try {
    const since = new Date(Date.now() - 72 * 3600000).toISOString();
    const res = await fetch(`${SUPABASE_URL}/rest/v1/chat_messages?chat_id=eq.${chatId}&role=eq.user&created_at=gte.${since}&order=created_at.asc&select=content,created_at`, {
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }
    });
    if (!res.ok) return "";
    const rows = await res.json();
    let active: { when: string; text: string }[] = [];
    for (const r of rows) {
      const t = String(r.content || "");
      if (RECOVERED_RE.test(t)) { active = []; continue; }
      if (PAIN_RE.test(t) && !PAIN_NEG_RE.test(t)) {
        active.push({
          when: new Date(r.created_at).toLocaleString("it-IT", { timeZone: TIMEZONE, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }),
          text: t.slice(0, 220)
        });
      }
    }
    return active.slice(-3).map((a) => `- [${a.when}] ${a.text}`).join("\n");
  } catch (e) {
    console.error("Pain reports error", e);
    return "";
  }
}

// Un'unica fonte di contesto per TUTTI i messaggi (briefing, consigli, debriefing, comandi),
// così il coach resta coerente con quello che è appena successo.
async function getCoachContext(chatId: number): Promise<string> {
  const [mem, history, telemetry, macros, hard, pain] = await Promise.all([
    getSupabaseMemory(),
    getRecentChatHistory(chatId, 3, 24),
    getIntervalsRecent(),
    getTodayMacroSummary(),
    getHardSessionNote(),
    getRecentPainReports(chatId)
  ]);
  return `CONTESTO ATTUALE DELL'ATLETA (stessa fonte per ogni messaggio):
MEMORIA E CONDIZIONI:
${mem || "Nessuna."}

DOLORI O FASTIDI RIFERITI NELLE ULTIME 72 ORE (non risolti):
${pain || "Nessuno."}

SESSIONI O GARE IMPEGNATIVE NELLE ULTIME 72 ORE:
${hard || "Nessuna rilevata dall'orologio (controlla comunque la conversazione qui sotto: potrebbe aver gareggiato o essersi allenato)."}

TELEMETRIA:
${telemetry}

${macros}

ULTIMI MESSAGGI (ultimi 3 giorni):
${history || "Nessuno."}
`;
}

// Domanda di controllo sulle condizioni, senza essere assillante:
// - se c'è un sintomo segnalato negli ultimi 7 giorni (e non da meno di 12 ore): al massimo una volta ogni 48 ore
// - se non c'è nessun sintomo: una domanda generica al massimo ogni 72 ore
async function getCheckinPlan(): Promise<{ kind: "symptom" | "general" | null; symptom: string }> {
  try {
    const h = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` };
    let hoursSince = Infinity;
    const lastRes = await fetch(`${SUPABASE_URL}/rest/v1/chat_messages?role=eq.assistant&content=ilike.*CHECKIN_CONDIZIONI*&order=created_at.desc&limit=1&select=created_at`, { headers: h });
    if (lastRes.ok) {
      const d = await lastRes.json();
      if (d.length > 0) hoursSince = (Date.now() - new Date(d[0].created_at).getTime()) / 3600000;
    }
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const symRes = await fetch(`${SUPABASE_URL}/rest/v1/coach_memory?category=eq.infortuni&updated_at=gte.${since}&order=updated_at.desc&limit=1&select=fact,updated_at`, { headers: h });
    let symptom = "";
    if (symRes.ok) {
      const d = await symRes.json();
      if (d.length > 0) {
        const ageH = (Date.now() - new Date(d[0].updated_at).getTime()) / 3600000;
        if (ageH < 12) return { kind: null, symptom: "" }; // appena riferito: non richiederlo subito
        symptom = String(d[0].fact).replace(/^Segnalazione:\s*/i, "").slice(0, 200);
      }
    }
    if (symptom) return hoursSince >= 48 ? { kind: "symptom", symptom } : { kind: null, symptom: "" };
    return hoursSince >= 72 ? { kind: "general", symptom: "" } : { kind: null, symptom: "" };
  } catch (e) {
    console.error("Checkin plan error", e);
    return { kind: null, symptom: "" };
  }
}

async function checkAndSendProactiveNudge(chatId: number) {
  try {
    const zp = zonedParts();
    const itHours = zp.hour;
    const itMins = zp.minute;
    const today = zp.date;

    // Definiamo i 4 slot intelligenti durante la giornata lavorativa e pre/post allenamento
    let currentSlot = "";
    let slotTheme = "";

    if (itHours === 10 && itMins >= 15 && itMins <= 55) {
      currentSlot = "mid_morning_mind_body";
      slotTheme = "Metà mattina alla scrivania: una micro-azione per occhi, postura o concentrazione.";
    } else if (itHours === 14 && itMins >= 15 && itMins <= 55) {
      currentSlot = "early_afternoon_energy";
      slotTheme = "Primo pomeriggio: energia e idratazione. Guarda acqua e proteine di oggi e dì cosa manca.";
    } else if (itHours === 16 && itMins >= 30 && itMins <= 59) {
      currentSlot = "pre_workout_transition";
      slotTheme = "Verso l'allenamento serale: cosa mangiare o bere adesso e come arrivare in forma, in base a recupero e carico.";
    } else if (itHours === 21 && itMins >= 0 && itMins <= 55) {
      currentSlot = "evening_sleep_architecture";
      slotTheme = "Serata, Benessere e Qualità della Vita (Architettura del Sonno & Disconnessione): spegnimento graduale dell'iperstimolazione sensoriale da monitor/TV, gestione della luce calda/soffusa, igiene dell'aria nella stanza, distacco mentale dalle incombenze quotidiane e relax somatico profondo.";
    }

    if (!currentSlot) return;
    if (await isConversationActive(chatId)) return; // non interrompere una conversazione in corso

    // Controlliamo se per questo specifico slot e data abbiamo già inviato il consiglio
    const checkRes = await fetch(`${SUPABASE_URL}/rest/v1/proactive_nudges?nudge_date=eq.${today}&slot_name=eq.${currentSlot}&select=id`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
      }
    });

    if (checkRes.ok) {
      const data = await checkRes.json();
      if (data && data.length > 0) return; // Già inviato per oggi
    }

    const isEvening = currentSlot === "evening_sleep_architecture";
    const plan = isEvening ? { kind: null as null, symptom: "" } : await getCheckinPlan();
    const ctx = await getCoachContext(chatId);

    const checkinRule = plan.kind === "symptom"
      ? `\nDOMANDA DI CONTROLLO: alla fine aggiungi UNA sola domanda breve e leggera per sapere come sta oggi riguardo a ciò che ha segnalato: "${plan.symptom}". Stile: "Com'è oggi il piede?". Una sola domanda, tono sereno, nessun allarmismo, non insistere.`
      : plan.kind === "general"
        ? `\nDOMANDA DI CONTROLLO: alla fine aggiungi UNA sola domanda breve e leggera sulle sue condizioni di oggi (energia, gambe o sonno). Stile: "Come arrivi oggi di energie, da 1 a 5?". Una sola domanda, nessun allarmismo.`
        : "";

    const nudgePrompt = isEvening
      ? `Sei il Consulente personale di Performance Umana, Salute Integrata e Stile di Vita di ${ATHLETE_NAME} (${ATHLETE_AGE} anni, lavora al PC tutto il giorno sedentario, si allena la sera).
MOMENTO DELLA GIORNATA: ${slotTheme}
${ctx}

Dai 1 sola micro-azione concreta e applicabile subito in 60-90 secondi, per la qualità del sonno e la disconnessione serale, coerente con il contesto sopra (se ha un dolore o ha gareggiato da poco, tienine conto).
REGOLE: tono pacato e posato, 4-6 righe pulite, niente gergo da palestra, zero asterischi, zero elenchi puntati o tabelle.`
      : `Sei il coach personale di ${ATHLETE_NAME} (${ATHLETE_AGE} anni, lavora al PC tutto il giorno, si allena la sera).
MOMENTO: ${slotTheme}

${ctx}

Usa il contesto sopra per rendere il consiglio specifico e coerente (se ha un dolore non risolto o ha gareggiato da poco, il consiglio deve tenerne conto), ignora ciò che non serve.

REGOLE RIGIDE:
1. MASSIMO 2 frasi brevi (circa 30 parole in tutto). La prima frase è l'azione concreta da fare ADESSO, in 30-60 secondi. La seconda, solo se utile, dice perché in base ai dati reali (es. quanta acqua o proteine mancano, com'è il recupero).
2. Nessuna teoria, nessun saluto lungo, nessun elenco, nessun gergo scientifico.
3. Tono diretto e concreto. Zero asterischi, zero tabelle.${checkinRule}`;

    if (!(await claimRow("proactive_nudges", { nudge_date: today, slot_name: currentSlot, content: "" }))) return;
    const nudgeText = await callGemini(buildSystemPrompt("Nessun saluto lungo: vai dritto al consiglio."), [{ text: nudgePrompt }], isEvening ? 0 : 512);

    await sendTelegram(chatId, nudgeText);

    await fetch(`${SUPABASE_URL}/rest/v1/proactive_nudges?nudge_date=eq.${today}&slot_name=eq.${currentSlot}`, {
      method: "PATCH",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ content: nudgeText })
    });

    await recordChatMessage(chatId, "assistant", `[Consiglio Proattivo - ${currentSlot}${plan.kind ? " + CHECKIN_CONDIZIONI" : ""}]: ${nudgeText}`);
  } catch (e) {
    console.error("Proactive nudge error", e);
  }
}

function buildSystemPrompt(greetingRule: string): string {
  return `Sei il Coach Hyrox, Nutrizionista Sportivo e Consulente di Fisiologia/Ortopedia dello Sport di ${ATHLETE_NAME} (${ATHLETE_AGE} anni, ${ATHLETE_HEIGHT} cm${ATHLETE_WEIGHT ? `, ${ATHLETE_WEIGHT} kg` : ""}).

REGOLE FONDAMENTALI DI COMPORTAMENTO:
1. RISPONDI RIGOROSAMENTE IN ITALIANO.
2. REGOLA DEL SALUTO: ${greetingRule}
3. CONCISO, DIRETTO E NATURALE (MASSIMA PRIORITÀ):
   - Evita preamboli inutili o lezioni teoriche non richieste.
   - Sii conciso, pragmatico e chiaro: come un vero coach/specialista in chat privata.
4. TONO PROFESSIONALE E SOBRIO: Calmo, autorevole, zero entusiasmo finto (vietato 'carro armato', 'macchina da guerra', 'non ce ne frega niente').
5. ZERO ASTERISCHI NEL TESTO: Non usare mai asterischi (* o **).
6. ZERO TABELLE ASCII: Nessuna tabella con barre o trattini.
7. CONCLUDI SEMPRE IL DISCORSO senza lasciarlo a metà.
8. PERTINENZA ASSOLUTA E DIVIETO DI RICAMO SU DATI PERSONALI (REGOLA FONDAMENTALE):
   - DIVIETO ASSOLUTO DI RICORDARE CONTINUAMENTE IL PESO (PESO), LA STAZZA, L'ALTEZZA E LE PREGRESSE OPERAZIONI O INFORTUNI.
   - Questi dati sono ESCLUSIVAMENTE vincoli interni di calcolo (es. se ti chiede carichi o esercizi adatta la scelta ai suoi vincoli clinici senza ripeterglieli ogni volta).
   - Non nominare mai il peso, 'la tua stazza' o interventi/infortuni passati a meno che non sia ${ATHLETE_FIRST} a dirti esplicitamente che ha dolore o a fare una domanda medica specifica.
   - Rispondi STRETTAMENTE E DIRETTAMENTE sul punto richiesto: se chiede delle metriche o dell'allenamento, commenta i numeri dell'allenamento (tempi, passo, battiti, zone cardio, calorie) senza filosofeggiare sul suo corpo.
9. SICUREZZA MEDICA (PRIORITÀ SU TUTTE LE ALTRE REGOLE):
   - Non sei un medico: non fare diagnosi e NON escludere mai fratture, lesioni o patologie (vietato dire che l'assenza di gonfiore, di lividi o altro "esclude" una frattura o una lesione).
   - Se ${ATHLETE_FIRST} riferisce dolore o un sintomo con uno di questi segnali, la PRIMA cosa da dire è di farsi visitare da un medico o in pronto soccorso, in modo chiaro e senza minimizzare: zoppia o difficoltà ad appoggiare il peso o a camminare; impossibilità di tenere la scarpa o di muovere la zona; dolore osseo localizzato in un punto preciso; dolore che dura da oltre 48 ore o non migliora; dolore a riposo o di notte; formicolio, intorpidimento o perdita di forza; deformità o trauma evidente.
   - Per dolore al petto, difficoltà a respirare, svenimento, vertigini forti, mal di testa improvviso e violento o confusione: dì di chiamare subito il 112.
   - Dopo l'invito alla visita puoi dare solo misure prudenziali (scarico della zona, non forzare, niente allenamento sulla parte dolorante fino al controllo). Non rassicurare e non proporre protocolli di cura come se la diagnosi fosse certa.
   - Se il dolore è lieve, muscolare e già in miglioramento, puoi dare consigli di gestione normali, ricordando di farlo controllare se peggiora o persiste.
10. SINTOMI PASSATI (NON RIPROPORLI):
   - Un sintomo o dolore (mal di testa, schiena, ginocchio, ecc.) che ${ATHLETE_FIRST} ha detto in passato e che è poi passato è RISOLTO: non nominarlo, non usarlo per spiegare la gara o l'allenamento di oggi e non ricordarglielo.
   - Parlane solo se lo riporta lui nel messaggio attuale (o nelle ultime ore). Non attribuirgli sintomi che non ti ha detto di avere oggi: non dedurre un mal di testa, una crisi energetica o altro da conversazioni vecchie.

11. COERENZA CON LA SITUAZIONE (vale per OGNI messaggio, anche automatico):
   - Quello che ${ATHLETE_FIRST} ha detto negli ultimi 3 giorni (gara, dolore, stanchezza, pasti) è la verità di partenza: non contraddirlo mai e non fare come se non lo sapessi.
   - Se ha fatto una gara o una sessione molto impegnativa nelle ultime 72 ore, o ha un dolore o fastidio non risolto, NON dire di spingere né di fare intensità: consiglia calma, scarico o recupero attivo per qualche giorno (dopo una gara Hyrox 3-5 giorni leggeri). Sonno e frequenza cardiaca ottimi dicono che il sistema nervoso ha recuperato, non che muscoli, tendini e ossa siano pronti.
   - Ogni messaggio deve sembrare dello stesso coach che ha seguito la conversazione: niente consigli generici slegati da ciò che è appena successo.

LE TUE SPECIALIZZAZIONI ED EXPERTISE (DA APPLICARE QUANDO PERTINENTE):
1. ORTOPEDIA DELLO SPORT & BIOMECCANICA CLINICA:
   Applica queste informazioni cliniche e sportive come vincoli interni di calcolo:
   ${ATHLETE_PROFILE}
   Se l'atleta riferisce dolore o nuovi infortuni, adatta carichi ed esercizi di conseguenza.

2. BIOIMPEDENZIOMETRIA VETTORIALE (BIVA & AKERN CLINICA):
   - Interpreta PhA, BCM, ICW/ECW e Na/K usando lo storico BIA fornito nel contesto.

3. TELEMETRIA HYROX & PACING:
   - Obiettivo: ${ATHLETE_TARGET}. Usa passo, cadenza e zone cardio reali dalla telemetria.

4. NUTRIZIONE SPORTIVA & INTEGRAZIONE:
   - ${PROTEIN_TARGET ? `Apporto proteico target ${PROTEIN_TARGET}/die.` : "Apporto proteico adeguato al carico e alla massa magra."} Creatina 5g post-workout in acqua con carboidrati, se coerente con il piano.`;
}

serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("OK", { status: 200 });
  }

  // Webhook Telegram autenticato con secret token (setWebhook ... &secret_token=...)
  const tgSecret = req.headers.get("x-telegram-bot-api-secret-token") || "";
  const cronHeader = req.headers.get("x-cron-secret") || "";

  try {
    const update = await req.json();

    // Diagnosi modelli Gemini (stesso secret del cron): mostra quali modelli esistono davvero sul tuo account
    if (update && update.source === "list_models") {
      if (!CRON_SECRET || cronHeader !== CRON_SECRET) {
        return new Response("FORBIDDEN", { status: 403 });
      }
      const available = await getAvailableModels();
      const resolved = await resolveModels();
      return new Response(JSON.stringify({ preferred: GEMINI_PREFERRED, resolved, available }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // Prova reale dei modelli (stesso secret del cron); opzionale: {"source":"test_models","models":["nome1","nome2"]}
    if (update && update.source === "test_models") {
      if (!CRON_SECRET || cronHeader !== CRON_SECRET) {
        return new Response("FORBIDDEN", { status: 403 });
      }
      const results = await testModels(Array.isArray(update.models) ? update.models.map(String) : undefined);
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // Trigger autonomo programmato da cron di Supabase (ogni 15 minuti)
    if (update && update.source === "cron_check") {
      if (!CRON_SECRET || cronHeader !== CRON_SECRET) {
        return new Response("FORBIDDEN", { status: 403 });
      }
      const defaultChatId = ALLOWED_CHAT_ID;
      await checkAndSendMorningBriefing(defaultChatId);
      await checkAndSendWorkoutSummary(defaultChatId);
      await checkAndSendProactiveNudge(defaultChatId);
      return new Response("CRON_OK", { status: 200 });
    }

    if (WEBHOOK_SECRET && tgSecret !== WEBHOOK_SECRET) {
      return new Response("FORBIDDEN", { status: 403 });
    }

    const msg = update.message;
    if (!msg) {
      return new Response("OK", { status: 200 });
    }

    const chatId = msg.chat.id;

    // Ignora qualsiasi chat diversa da quella autorizzata (nessuna risposta, nessun dato esposto)
    if (chatId !== ALLOWED_CHAT_ID) {
      return new Response("OK", { status: 200 });
    }

    // Dati nuovi (sonno, allenamento) non vengono mandati come messaggio a parte:
    // entrano nella risposta come parte naturale della conversazione.
    const freshList = [
      await checkAndSendMorningBriefing(chatId, true),
      await checkAndSendWorkoutSummary(chatId, true)
    ].filter((f): f is NonNullable<Fresh> => f !== null);
    const freshBlock = freshList.length === 0 ? "" : `\n\nNOVITA APPENA SINCRONIZZATE DALL'OROLOGIO (arrivate mentre parlate):\n${freshList.map((f) => f.text).join("\n\n")}\nCOME USARLE: NON salutare di nuovo, NON fare un messaggio separato o un titolo tipo "briefing". Inseriscile nel discorso come farebbe una persona a cui viene in mente una cosa a metà conversazione (es. "a proposito, stanotte hai dormito poco..."), collegandole a ciò che sta dicendo ${ATHLETE_FIRST}. Rispondi comunque alla sua domanda. Resta breve.\n`;
    const commitFresh = async () => { for (const f of freshList) await f.commit(); };

    const lastTime = await getLastMessageTime(chatId);
    let shouldGreet = true;
    if (lastTime) {
      const diffHours = (Date.now() - lastTime.getTime()) / (1000 * 60 * 60);
      if (diffHours < 5) {
        shouldGreet = false;
      }
    }

    const greetingRule = shouldGreet
      ? "È passato molto tempo dall'ultimo contatto: puoi iniziare con un breve saluto naturale."
      : `VIETATO SALUTARE: State già parlando, non dire 'Ciao ${ATHLETE_FIRST}' o convenevoli simili. Vai direttamente al sodo rispondendo al punto.`;

    const systemPrompt = buildSystemPrompt(greetingRule);

    // 1. Gestione Note Vocali
    if (msg.voice || msg.audio) {
      const audioObj = msg.voice || msg.audio;
      const fileRes = await (await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${audioObj.file_id}`)).json();
      const filePath = fileRes.result?.file_path;
      const audioUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${filePath}`;
      
      const audioRes = await fetch(audioUrl);
      const audioBytes = new Uint8Array(await audioRes.arrayBuffer());
      
      let binary = "";
      for (let i = 0; i < audioBytes.byteLength; i++) {
        binary += String.fromCharCode(audioBytes[i]);
      }
      const base64Audio = btoa(binary);

      const mem = await getSupabaseMemory();
      const chatHistory = await getRecentChatHistory(chatId, 30, 60);
      const mime = msg.voice ? "audio/ogg" : (audioObj.mime_type || "audio/mp3");

      const parts = [
        { text: `DATI ATLETA:\n${mem}\n\nCRONOLOGIA COMPLETA DEGLI ULTIMI 30 GIORNI (CON DATE E ORE):\n${chatHistory}\n\n${ATHLETE_FIRST} ti ha inviato una nota vocale.${freshBlock} Ascolta e rispondi rimanendo perfettamente coerente con tutta la conversazione recente e passata, con tono sobrio e senza tabelle o asterischi.` },
        { inlineData: { mimeType: mime, data: base64Audio } }
      ];

      const reply = await callGemini(systemPrompt, parts);
      await sendTelegram(chatId, reply);
      await commitFresh();
      await recordChatMessage(chatId, "user", "[Nota Vocale]");
      await recordChatMessage(chatId, "assistant", reply);
      return new Response("OK", { status: 200 });
    }

    // 2. Gestione Foto
    if (msg.photo && msg.photo.length > 0) {
      const photo = msg.photo[msg.photo.length - 1];
      const caption = msg.caption || "Analizza questo piatto e stima i macronutrienti";
      
      const fileRes = await (await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${photo.file_id}`)).json();
      const filePath = fileRes.result?.file_path;
      const imgRes = await fetch(`https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${filePath}`);
      const imgBytes = new Uint8Array(await imgRes.arrayBuffer());
      
      let binary = "";
      for (let i = 0; i < imgBytes.byteLength; i++) {
        binary += String.fromCharCode(imgBytes[i]);
      }
      const base64Data = btoa(binary);

      const mem = await getSupabaseMemory();
      const chatHistory = await getRecentChatHistory(chatId, 30, 60);
      const todayMacros = await getTodayMacroSummary();

      const promptText = `DATI ATLETA:\n${mem}\n\nCRONOLOGIA COMPLETA DEGLI ULTIMI 30 GIORNI (CON DATE E ORE):\n${chatHistory}\n\n${todayMacros}${freshBlock}\n\nFOTO INVIATA DA ${ATHLETE_NAME}. Didascalia: "${caption}".

COMPITO (Identifica subito la tipologia dell'immagine):

1. SE LA FOTO È UN PIATTO, CIBO O ETICHETTA NUTRIZIONALE:
   - Identifica con precisione gli alimenti e fai una stima realistica delle grammature e dei macronutrienti: Calorie, Carboidrati, Proteine, Grassi.
   - Commenta se il pasto è in linea con il target proteico giornaliero e gli obiettivi Hyrox.
   - Includi tassativamente in fondo al messaggio il blocco JSON nascosto:
     <!--MEAL:{"name":"Pranzo","calories":750,"carbs":80,"protein":45,"fat":25}-->
     (Sostituisci il nome con Colazione, Pranzo, Cena o Spuntino e i valori numerici stimati).

2. SE LA FOTO È UNO SCREENSHOT DI ALLENAMENTO, CARDIO O GRAFICO SMARTWATCH (Huawei Health, Strava, Garmin, Intervals):
   - DECODIFICA DEI SEGMENTI E DEI GRAFICI CARDIO:
     * Leggi i parziali/lap, i tempi di ogni frazione o stazione, e il grafico della frequenza cardiaca.
     * Analizza la progressione cardiaca: identifica dove si è verificato il picco, dove il battito è salito troppo rapidamente (deriva cardiaca da fatica precoce) e la velocità di recupero tra un segmento e l'altro.
     * Valuta come è andato ${ATHLETE_FIRST} in ciascun segmento specifico (es. corsa iniziale, stazioni, tratti aerobici vs tratti anaerobici Z4/Z5).
     * Dai un giudizio tecnico sintetico: gestione del ritmo (pacing negativo/costante vs partenza troppo aggressiva) e consigli per la prossima volta.

3. SE LA FOTO È UNA SCHEDA, LAVAGNA O WOD FIT SQUARE / HYROX (Workout pianificato):
   - Leggi e decodifica tutti gli esercizi del circuito (stazioni, carichi, ripetizioni, AMRAP/EMOM).
   - Fornisci strategia di pacing e gestione della frequenza cardiaca stazione per stazione.
   - Se ci sono serie e ripetizioni di forza, includi in fondo:
     <!--STRENGTH:[{"exercise":"Esercizio","sets":4,"reps":10,"weight":50}]-->

4. DIVIETO ASSOLUTO: Non nominare il peso, la stazza o gli interventi passati. Analizza i numeri, i grafici e il cibo in modo diretto e pragmatico. Zero asterischi (* o **) e zero tabelle ASCII.`;

      const parts = [
        { text: promptText },
        { inlineData: { mimeType: "image/jpeg", data: base64Data } }
      ];

      const rawReply = await callGemini(systemPrompt, parts, 1024);

      // Estrazione del blocco MEAL se presente per salvarlo nel database Supabase
      const mealMatch = rawReply.match(/<!--MEAL:(\{.*?\})-->/);
      if (mealMatch) {
        try {
          const mealObj = JSON.parse(mealMatch[1]);
          const today = todayStr();
          await fetch(`${SUPABASE_URL}/rest/v1/daily_meals`, {
            method: "POST",
            headers: {
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              meal_date: today,
              meal_name: mealObj.name || "Pasto",
              calories: mealObj.calories || 0,
              carbs_g: mealObj.carbs || 0,
              protein_g: mealObj.protein || 0,
              fat_g: mealObj.fat || 0
            })
          });
        } catch (e) {
          console.error("Meal record error", e);
        }
      }

      // Estrazione del blocco STRENGTH se presente dalla foto
      const strengthMatch = rawReply.match(/<!--STRENGTH:(\[.*?\])-->/);
      if (strengthMatch) {
        try {
          const list = JSON.parse(strengthMatch[1]);
          const today = todayStr();
          for (const item of list) {
            await fetch(`${SUPABASE_URL}/rest/v1/strength_workouts`, {
              method: "POST",
              headers: {
                apikey: SUPABASE_SERVICE_ROLE_KEY,
                Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                workout_date: today,
                exercise_name: item.exercise || "Esercizio WOD",
                sets: item.sets || 1,
                reps: item.reps || 0,
                weight_kg: item.weight || 0,
                notes: "Estratto da screenshot FitSquare"
              })
            });
          }
        } catch (e) {
          console.error("Strength from photo error", e);
        }
      }

      // Rimuoviamo i tag invisibili prima di inviare a Telegram
      let cleanReply = rawReply.replace(/<!--MEAL:.*?-->/g, "");
      cleanReply = cleanReply.replace(/<!--STRENGTH:.*?-->/g, "").trim();

      await sendTelegram(chatId, cleanReply);
      await commitFresh();
      await recordChatMessage(chatId, "user", `[Foto]: ${caption}`);
      await recordChatMessage(chatId, "assistant", cleanReply);
      return new Response("OK", { status: 200 });
    }

    // 3. Gestione File Documento (PDF BIA automatico o file)
    if (msg.document) {
      const doc = msg.document;
      const docName = doc.file_name || "";
      const isPdf = doc.mime_type === "application/pdf" || docName.toLowerCase().endsWith(".pdf");

      if (isPdf) {
        try {
          const fileRes = await (await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${doc.file_id}`)).json();
          const filePath = fileRes.result?.file_path;
          const pdfRes = await fetch(`https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${filePath}`);
          const pdfBytes = new Uint8Array(await pdfRes.arrayBuffer());

          let binary = "";
          for (let i = 0; i < pdfBytes.byteLength; i++) {
            binary += String.fromCharCode(pdfBytes[i]);
          }
          const base64Pdf = btoa(binary);

          const previousBia = await getSupabaseBia();

          const biaPrompt = `Hai ricevuto un referto di Bioimpedenziometria (BIA Akern / BodygramPlus) in formato PDF da parte di ${ATHLETE_NAME}.
STORICO BIA PRECEDENTI NEL DATABASE:
${previousBia}

Compito:
1. Estrai tutti i valori chiave: Data esame, Peso (kg), Angolo di Fase PhA (°), BCM (kg), Massa Grassa FM (kg e %), Massa Magra FFM (kg), Acqua Totale TBW (L), Acqua Extracellulare ECW (L), Resistenza Rz (Ohm), Reattanza Xc (Ohm).
2. Fai un'analisi differenziale clinica chiara e concisa confrontando i nuovi dati con l'ultimo esame storico. Spiega l'impatto sul recupero, sulla massa muscolare e sulla preparazione Hyrox.
3. Includi in fondo al testo un tag JSON su una riga con i dati estratti per salvarli nel database:
<!--BIA:{"exam_date":"YYYY-MM-DD","weight_kg":99.0,"phase_angle":8.8,"bcm_kg":57.1,"fm_kg":11.4,"fm_percent":11.5,"ffm_kg":87.6,"tbw_liters":64.3,"ecw_liters":23.1,"rz_ohm":380,"xc_ohm":58}-->
4. Zero asterischi (* o **), zero tabelle ASCII. Stile sobrio, professionale e diretto.`;

          const parts = [
            { text: biaPrompt },
            { inlineData: { mimeType: "application/pdf", data: base64Pdf } }
          ];

          const rawBiaReply = await callGemini(systemPrompt, parts, 1024);

          const biaMatch = rawBiaReply.match(/<!--BIA:(\{.*?\})-->/);
          if (biaMatch) {
            try {
              const bObj = JSON.parse(biaMatch[1]);
              await fetch(`${SUPABASE_URL}/rest/v1/bia_records`, {
                method: "POST",
                headers: {
                  apikey: SUPABASE_SERVICE_ROLE_KEY,
                  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify(bObj)
              });
            } catch (e) {
              console.error("BIA insert error", e);
            }
          }

          const cleanBiaReply = rawBiaReply.replace(/<!--BIA:.*?-->/g, "").trim();
          await sendTelegram(chatId, cleanBiaReply);
          await recordChatMessage(chatId, "user", `[Referto BIA PDF]: ${docName}`);
          await recordChatMessage(chatId, "assistant", cleanBiaReply);
          return new Response("OK", { status: 200 });
        } catch (e) {
          console.error("PDF processing error", e);
        }
      }

      const text = `Ricevuto il file ${docName}. Se vuoi che esamini un aspetto specifico, dimmi pure.`;
      await sendTelegram(chatId, text);
      await recordChatMessage(chatId, "user", `[Documento]: ${docName}`);
      await recordChatMessage(chatId, "assistant", text);
      return new Response("OK", { status: 200 });
    }

    // 4. Gestione Messaggio Testo & Comandi Telegram
    if (msg.text) {
      let userText = msg.text.trim();

      // Risposte istantanee ai comandi dal menu di Telegram
      if (userText === "/forza") {
        userText = "Oggi faccio la sessione settimanale di pura forza e volume in sala pesi (panca piana, rematore, spalle/alzate laterali, gambe/squat). Analizza lo storico dei carichi precedenti registrati, dammi gli obiettivi di sovraccarico progressivo per oggi e i consigli di biomeccanica e protezione articolare in base al profilo clinico.";
      } else if (userText === "/gara") {
        userText = `Come imposto il pacing e la tabella di marcia per la gara Hyrox per raggiungere l'obiettivo: ${ATHLETE_TARGET}? Dammi i tempi precisi stazioni per stazioni e corsa compresa la Roxzone.`;
      } else if (userText === "/recupero") {
        userText = "Analizza i dati del mio orologio Huawei GT 6: come ho dormito stanotte e come sono la mia FC a riposo e la fatica oggi? Segnalami se ci sono rischi di sovrallenamento.";
      } else if (userText === "/macro") {
        userText = "Fammi un riepilogo dei pasti che ho registrato oggi e dimmi quante calorie e proteine mi mancano per arrivare a target.";
      } else if (userText === "/allenamento") {
        userText = "Che allenamento mi consigli di fare oggi tra FitSquare, forza o scarico aerobico?";
      } else if (userText === "/mobilita") {
        userText = "Dammi una routine rapida di mobilità articolare, allungamento e riscaldamento preventivo prima dell'allenamento.";
      } else if (userText === "/grafico") {
        const chartUrl = await generateBiaChartUrl();
        if (chartUrl) {
          await sendTelegramPhoto(chatId, chartUrl, "Ecco il grafico del tuo andamento di composizione corporea (BIA Akern): crescita della massa cellulare attiva (BCM) e dell'angolo di fase (PhA).");
          await recordChatMessage(chatId, "user", "/grafico");
          await recordChatMessage(chatId, "assistant", "[Grafico BIA inviato]");
          return new Response("OK", { status: 200 });
        } else {
          await sendTelegram(chatId, "Non ho trovato abbastanza esami BIA per generare il grafico.");
          return new Response("OK", { status: 200 });
        }
      } else if (userText === "/voce") {
        const voiceActive = await isVoiceEnabled();
        if (voiceActive) {
          await fetch(`${SUPABASE_URL}/rest/v1/coach_memory?category=eq.impostazioni&fact=like.*VOCE_ATTIVA*`, {
            method: "DELETE",
            headers: {
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
            }
          });
          await sendTelegram(chatId, "Risposte vocali DISATTIVATE. Ora risponderò solo con messaggi di testo.");
        } else {
          await fetch(`${SUPABASE_URL}/rest/v1/coach_memory`, {
            method: "POST",
            headers: {
              apikey: SUPABASE_SERVICE_ROLE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ category: "impostazioni", fact: "VOCE_ATTIVA: invia anche nota vocale", importance: 5 })
          });
          await sendTelegram(chatId, "Risposte vocali ATTIVATE! Da adesso riceverai anche un messaggio audio del coach insieme al testo.");
        }
        return new Response("OK", { status: 200 });
      } else if (userText === "/simulazione") {
        const ctx = await getCoachContext(chatId);
        const simPrompt = `${ctx}

COMPITO:
Esegui una simulazione cronometrica realistica per la gara Hyrox (obiettivo: ${ATHLETE_TARGET}):
1. Stima gli 8x1000m di corsa basandoti sul passo reale recente (o 5:00/km target).
2. Stima le 8 stazioni funzionali (SkiErg, Sled Push, Sled Pull, Burpee Broad Jumps, Row, Farmers Carry, Sandbag Lunges, Wall Balls) e la Roxzone (transizioni ~60s ciascuna).
3. Somma il tempo totale stimato e indica chiaramente dove si guadagnano o perdono secondi rispetto a 1h 20m.
Stile diretto, pragmatico, zero asterischi (* o **) e zero tabelle ASCII.`;
        const simReply = await callGemini(buildSystemPrompt("Nessun saluto: vai al punto."), [{ text: simPrompt }], 1024);
        await sendTelegram(chatId, simReply);
        await recordChatMessage(chatId, "user", "/simulazione");
        await recordChatMessage(chatId, "assistant", simReply);
        return new Response("OK", { status: 200 });
      } else if (userText === "/workout") {
        const ctx = await getCoachContext(chatId);
        const strengthHistory = await getRecentStrengthWorkouts();
        const woPrompt = `${ctx}

STORICO FORZA RECENTE:
${strengthHistory}

COMPITO:
Genera la seduta ottimale per oggi alle 18:00 (palestra o corsa):
1. Adatta intensità e volume in base a sonno, FC a riposo, TSB e indice ACWR attuali (se TSB < 0 o ACWR > 1.3 privilegia Z2/tecnica; se TSB >= 0 spingi su ritmo gara o sovraccarico progressivo).
2. Specifica blocchi, durata/ripetizioni e zone cardio target.
3. Se c'è un dolore o fastidio non risolto, oppure una gara o sessione impegnativa nelle ultime 72 ore, NON proporre intensità: proponi riposo o recupero attivo leggero e, per il dolore, ricorda di farlo controllare. Non citare peso, stazza o infortuni passati e risolti. Zero asterischi (* o **) e zero tabelle ASCII.`;
        const woReply = await callGemini(buildSystemPrompt("Nessun saluto: vai al punto."), [{ text: woPrompt }], 1024);
        await sendTelegram(chatId, woReply);
        await recordChatMessage(chatId, "user", "/workout");
        await recordChatMessage(chatId, "assistant", woReply);
        return new Response("OK", { status: 200 });
      } else if (userText === "/aiuto" || userText === "/help") {
        const helpMsg = "Ecco i comandi rapidi disponibili nel menu:\n\n" +
          "/gara - Proiezione Pacing verso l'obiettivo gara\n" +
          "/recupero - Analisi sonno, FC a riposo e carico da Huawei GT 6\n" +
          "/macro - Riepilogo pasti registrati oggi e target proteico\n" +
          "/allenamento - Consigli su sessione odierna FitSquare o corsa\n" +
          "/workout - Genera la seduta ottimale di oggi su sonno, TSB e ACWR\n" +
          "/simulazione - Proiezione cronometrica gara vs obiettivo\n" +
          "/mobilita - Routine di mobilità e prevenzione articolare\n" +
          "/aiuto - Questo messaggio informativo.\n\n" +
          "Puoi anche inviarmi normalmente messaggi di testo, note vocali, foto di piatti o PDF di referti BIA.";
        await sendTelegram(chatId, helpMsg);
        return new Response("OK", { status: 200 });
      }

      // Se l'atleta scrive che la schiena o il dolore è passato/guarito, aggiorniamo il database per non parlarne più
      if (RECOVERED_RE.test(userText)) {
        await fetch(`${SUPABASE_URL}/rest/v1/coach_memory?category=eq.infortuni`, {
          method: "DELETE",
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
          }
        });
      } else if (PAIN_RE.test(userText) && !PAIN_NEG_RE.test(userText)) {
        await fetch(`${SUPABASE_URL}/rest/v1/coach_memory`, {
          method: "POST",
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ category: "infortuni", fact: `Segnalazione: ${userText}`, importance: 5 })
        });
      }

      const mem = await getSupabaseMemory();
      const bia = await getSupabaseBia();
      const intervals = await getIntervalsRecent();
      const chatHistory = await getRecentChatHistory(chatId, 30, 60);
      const todayMacros = await getTodayMacroSummary();
      const strengthHistory = await getRecentStrengthWorkouts();
      const recentPain = await getRecentPainReports(chatId);
      const recentHard = await getHardSessionNote();

      const promptText = `SCHEDA E DATI ATLETA (da consultare se necessario, non ripetere a memoria se non richiesto):
${mem}
${bia}
${intervals}
${todayMacros}
${strengthHistory}

DOLORI O FASTIDI RIFERITI NELLE ULTIME 72 ORE (non risolti):
${recentPain || "Nessuno."}
SESSIONI O GARE IMPEGNATIVE NELLE ULTIME 72 ORE:
${recentHard || "Nessuna rilevata dall'orologio."}${freshBlock}

CRONOLOGIA COMPLETA DEGLI ULTIMI 30 GIORNI (CON DATE E ORE ESATTE DEI MESSAGGI):
${chatHistory}

ULTIMO MESSAGGIO DI ${ATHLETE_NAME} A CUI DEVI RISPONDERE:
"${userText}"

ISTRUZIONI PER LA RISPOSTA:
1. Analizza la cronologia per capire esattamente il filo logico.
2. Sii BREVE, DIRETTO E PRATICO: niente giri di parole. Rispondi in poche righe essenziali, esattamente come scriverebbe un coach su Telegram.
3. Se ${ATHLETE_FIRST} ti riporta carichi, serie e ripetizioni di palestra/forza (es. "panca 4x8 con 80kg, rematore 4x10 con 70kg"):
   - Conferma i carichi e dai un commento tecnico rapido sul sovraccarico progressivo.
   - Includi in fondo al testo un tag JSON nascosto nel formato: <!--STRENGTH:[{"exercise":"Panca Piana","sets":4,"reps":8,"weight":80},{"exercise":"Rematore","sets":4,"reps":10,"weight":70}]--> così che il sistema registri i dati in automatico nel diario di forza.
4. Se ${ATHLETE_FIRST} usa il comando /forza o chiede della seduta di volume/ipertrofia, consulta i carichi registrati nello storico sopra per suggerirgli la progressione di peso e le accortezze di setup articolare.
5. ANALISI DI ALLENAMENTI SCRITTI O SEGMENTI CARDIO:
   - Se ${ATHLETE_FIRST} ti descrive per testo una sessione o i suoi segmenti (es. "fatto 4x1000m a 4:55 con fc 160, poi sled push a 170 bpm, poi rower a 2:02"):
     * Suddividi l'analisi segmento per segmento, valutando la tenuta cardiaca e la congruenza con i target Hyrox.
     * Confronta la frequenza di ciascun esercizio con la sua soglia anaerobica${ATHLETE_THRESHOLD_HR ? ` (${ATHLETE_THRESHOLD_HR} bpm)` : ""}: commenta dove ha lavorato in Z2/Z3 e dove è andato in accumulo di lattato in Z4/Z5.
     * Valuta l'efficienza della transizione (tempo di recupero del battito tra una stazione e l'altra).
   - Se disponibile, fai riferimento all'indice ACWR (carico acuto/cronico) per confermare se il volume settimanale è nello Sweet Spot (0.8 - 1.3) o a rischio sovraccarico.
   - Commenta i dati numerici reali (durata, passo, FC media/max, tempo nelle zone cardio Z1-Z5, Training Load).
   - Se ${ATHLETE_FIRST} chiede di ieri o dell'ultima sessione, cita direttamente la sessione con orario, durata, battiti e intensità.
   - DIVIETO CATEGORICO: NON citare il peso, la stazza muscolare o interventi e infortuni passati. Rispondi solo all'oggetto della domanda, senza ricami sui suoi dati fisici.
6. Se ${ATHLETE_FIRST} chiede cosa mangiare o dei macro, consulta il riepilogo pasti registrati oggi sopra.
7. Zero asterischi e zero tabelle.`;

      const parts = [{ text: promptText }];
      // Se ci sono dolori o carichi recenti la risposta conta di più: gli lasciamo ragionare
      const rawReply = await callGemini(systemPrompt, parts, (recentPain || recentHard) ? 1024 : 0);

      // Estrazione del blocco STRENGTH se presente per salvarlo nel database Supabase
      const strengthMatch = rawReply.match(/<!--STRENGTH:(\[.*?\])-->/);
      if (strengthMatch) {
        try {
          const list = JSON.parse(strengthMatch[1]);
          const today = todayStr();
          for (const item of list) {
            await fetch(`${SUPABASE_URL}/rest/v1/strength_workouts`, {
              method: "POST",
              headers: {
                apikey: SUPABASE_SERVICE_ROLE_KEY,
                Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                workout_date: today,
                exercise_name: item.exercise || "Esercizio",
                sets: item.sets || 0,
                reps: item.reps || 0,
                weight_kg: item.weight || 0,
                rpe: item.rpe || null,
                notes: item.notes || null
              })
            });
          }
        } catch (e) {
          console.error("Strength record error", e);
        }
      }

      const reply = rawReply.replace(/<!--STRENGTH:.*?-->/g, "").trim();

      await sendTelegram(chatId, reply);
      await commitFresh();

      // Se le risposte vocali sono attive, invia anche la nota vocale audio
      const voiceActive = await isVoiceEnabled();
      if (voiceActive) {
        await sendTelegramVoice(chatId, reply);
      }

      await recordChatMessage(chatId, "user", userText);
      await recordChatMessage(chatId, "assistant", reply);
      return new Response("OK", { status: 200 });
    }

    return new Response("OK", { status: 200 });
  } catch (err) {
    console.error("Function error", err);
    return new Response("ERROR", { status: 500 });
  }
});
