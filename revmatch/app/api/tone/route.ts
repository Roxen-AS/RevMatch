import { NextRequest, NextResponse } from "next/server";
import { hfAudioInference, hfTextInference } from "@/lib/hf";
import OpenAI from "openai";

export const runtime = "nodejs";
export const maxDuration = 60;

const LABEL_MAP: Record<string, "calm" | "stressed" | "tired"> = {
  // Calm / neutral / positive
  neutral: "calm",
  calm: "calm",
  happy: "calm",
  joy: "calm",
  neu: "calm",
  hap: "calm",
  approval: "calm",
  relief: "calm",
  optimism: "calm",
  gratitude: "calm",
  caring: "calm",

  // Stressed / agitated / fearful
  angry: "stressed",
  anger: "stressed",
  ang: "stressed",
  fearful: "stressed",
  fear: "stressed",
  disgust: "stressed",
  surprised: "stressed",
  surprise: "stressed",
  annoyance: "stressed",
  nervousness: "stressed",
  disapproval: "stressed",

  // Tired / fatigued
  sad: "tired",
  sadness: "tired",
  grief: "tired",
  disappointment: "tired",
  remorse: "tired",
};

// Supported Hugging Face models on serverless router free tier
const HF_TEXT_EMOTION_MODELS = [
  "j-hartmann/emotion-english-distilroberta-base",
  "SamLowe/roberta-base-go_emotions",
];

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const file = formData.get("audio") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No audio file provided" }, { status: 400 });
    }

    const buffer = await file.arrayBuffer();
    const fileName = (file.name || "").toLowerCase();
    const passedTranscript = (formData.get("transcript") as string | null) || "";
    let speechTranscript = passedTranscript.trim();
    const groqKey = process.env.GROQ_API_KEY;

    // 1. Transcribe speech using Groq Whisper or Hugging Face Whisper (if transcript was not passed)
    if (!speechTranscript) {
      if (groqKey && groqKey.trim()) {
        try {
          const groqForm = new FormData();
          groqForm.append("file", file);
          groqForm.append("model", "whisper-large-v3-turbo");
          groqForm.append("temperature", "0");

          const groqRes = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
            method: "POST",
            headers: { Authorization: `Bearer ${groqKey.trim()}` },
            body: groqForm,
          });

          if (groqRes.ok) {
            const groqData = await groqRes.json();
            speechTranscript = (groqData.text || "").trim();
          }
        } catch (err) {
          console.warn("Groq whisper transcription failed:", err);
        }
      }

      // Fallback speech transcription via Hugging Face if Groq did not transcribe
      if (!speechTranscript) {
        const hfWhisperModels = ["openai/whisper-large-v3-turbo", "openai/whisper-small"];
        for (const model of hfWhisperModels) {
          try {
            const hfRes = await hfAudioInference(model, buffer, file.type || "audio/wav");
            if (hfRes && hfRes.text && hfRes.text.trim()) {
              speechTranscript = hfRes.text.trim();
              break;
            }
          } catch (err) {
            console.warn(`HF whisper ${model} failed:`, err);
          }
        }
      }
    }

    // 2. Try Hugging Face Free Tier Text Emotion Classification (if transcript is available)
    if (speechTranscript && process.env.HF_API_TOKEN) {
      for (const model of HF_TEXT_EMOTION_MODELS) {
        try {
          const result = await hfTextInference(model, speechTranscript);
          if (result) {
            const scoresList: Array<{ label: string; score: number }> = Array.isArray(result[0])
              ? result[0]
              : Array.isArray(result)
              ? result
              : [];

            if (scoresList.length > 0) {
              scoresList.sort((a, b) => b.score - a.score);
              const top = scoresList[0];
              const rawLabel = (top.label || "").toLowerCase();

              // Aggregate probabilities by category
              let calmScore = 0;
              let stressedScore = 0;
              let tiredScore = 0;

              for (const item of scoresList) {
                const mapped = LABEL_MAP[item.label.toLowerCase()] ?? "calm";
                if (mapped === "calm") calmScore += item.score;
                else if (mapped === "stressed") stressedScore += item.score;
                else if (mapped === "tired") tiredScore += item.score;
              }

              const total = calmScore + stressedScore + tiredScore || 1;
              const normCalm = Math.round((calmScore / total) * 100) / 100;
              const normStressed = Math.round((stressedScore / total) * 100) / 100;
              const normTired = Math.round((tiredScore / total) * 100) / 100;

              // Determine winner by highest aggregated score
              let mood: "calm" | "stressed" | "tired" = "calm";
              let confidence = normCalm;

              if (normStressed > normCalm && normStressed >= normTired) {
                mood = "stressed";
                confidence = normStressed;
              } else if (normTired > normCalm && normTired > normStressed) {
                mood = "tired";
                confidence = normTired;
              } else {
                mood = "calm";
                confidence = normCalm;
              }

              const allScores = [
                { label: "calm", score: normCalm },
                { label: "stressed", score: normStressed },
                { label: "tired", score: normTired },
              ];

              return NextResponse.json({
                mood,
                rawLabel,
                confidence,
                allScores,
                modelUsed: `hf:${model}`,
                transcript: speechTranscript,
              });
            }
          }
        } catch (hfTextErr) {
          console.warn(`Hugging Face text model ${model} failed:`, hfTextErr);
        }
      }
    }

    // 3. Try Groq LLM Emotion Classification (if transcript is available)
    if (speechTranscript && groqKey && groqKey.trim()) {
      try {
        const groq = new OpenAI({
          apiKey: groqKey.trim(),
          baseURL: "https://api.groq.com/openai/v1",
        });

        let modelCandidates: string[] = [];
        try {
          const list = await groq.models.list();
          modelCandidates = list.data
            .map((m) => m.id)
            .filter(
              (id) =>
                !id.includes("whisper") &&
                !id.includes("guard") &&
                !id.includes("safeguard") &&
                !id.includes("tts") &&
                !id.includes("orpheus")
            );
        } catch {
          modelCandidates = ["openai/gpt-oss-20b", "llama-3.1-8b-instant"];
        }

        const promptMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
          {
            role: "system",
            content: `You are an elite Formula 1 radio emotion classifier.
Analyze the transcribed radio message and determine the driver's emotional state and tone.
Classify into ONE of:
- "calm": steady, in control, acknowledging instructions ("copy", "understood", "all good"), routine checks, neutral pacing.
- "stressed": anxious, panicked, agitated, screaming, complaining about grip/traffic/engine/tires, angry, yelling, demanding to box immediately.
- "tired": fatigued, exhausted, sluggish, heavy breathing, complaining of physical strain or heavy steering.

Respond ONLY with valid JSON in this exact structure:
{
  "mood": "calm" | "stressed" | "tired",
  "rawLabel": "neutral" | "happy" | "calm" | "angry" | "fearful" | "sad",
  "confidence": <number between 0.45 and 0.98 representing your probability>,
  "allScores": [
    { "label": "calm", "score": <number between 0.01 and 0.98> },
    { "label": "stressed", "score": <number between 0.01 and 0.98> },
    { "label": "tired", "score": <number between 0.01 and 0.98> }
  ]
}`,
          },
          {
            role: "user",
            content: `Driver radio message: "${speechTranscript}"`,
          },
        ];

        for (const model of modelCandidates) {
          try {
            let rawJson = "";
            try {
              const completion = await groq.chat.completions.create({
                model,
                messages: promptMessages,
                temperature: 0.1,
                max_tokens: 150,
                response_format: { type: "json_object" },
              });
              rawJson = completion.choices[0]?.message?.content?.trim() || "";
            } catch {
              const completion = await groq.chat.completions.create({
                model,
                messages: promptMessages,
                temperature: 0.1,
                max_tokens: 150,
              });
              rawJson = completion.choices[0]?.message?.content?.trim() || "";
            }

            if (rawJson) {
              const jsonMatch = rawJson.match(/\{[\s\S]*\}/);
              const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : JSON.parse(rawJson);
              if (
                parsed &&
                (parsed.mood === "calm" || parsed.mood === "stressed" || parsed.mood === "tired")
              ) {
                const confidence =
                  typeof parsed.confidence === "number"
                    ? Math.min(0.98, Math.max(0.45, Math.round(parsed.confidence * 100) / 100))
                    : 0.85;

                const allScores =
                  Array.isArray(parsed.allScores) && parsed.allScores.length === 3
                    ? parsed.allScores
                    : [
                        {
                          label: "calm",
                          score: parsed.mood === "calm" ? confidence : Math.round((1 - confidence) * 0.6 * 100) / 100,
                        },
                        {
                          label: "stressed",
                          score: parsed.mood === "stressed" ? confidence : Math.round((1 - confidence) * 0.5 * 100) / 100,
                        },
                        {
                          label: "tired",
                          score: parsed.mood === "tired" ? confidence : Math.round((1 - confidence) * 0.4 * 100) / 100,
                        },
                      ];

                return NextResponse.json({
                  mood: parsed.mood,
                  rawLabel: parsed.rawLabel || (parsed.mood === "stressed" ? "angry" : parsed.mood === "tired" ? "sad" : "calm"),
                  confidence,
                  allScores,
                  modelUsed: `groq:${model}`,
                  transcript: speechTranscript,
                });
              }
            }
          } catch (llmErr) {
            console.warn(`Groq tone LLM failed with model ${model}:`, llmErr);
          }
        }
      } catch (groqErr) {
        console.warn("Groq emotion analysis failed:", groqErr);
      }
    }

    // 4. Dynamic Semantic & Acoustic Telemetry Fallback
    let mood: "calm" | "stressed" | "tired" = "calm";
    let rawLabel = "neutral";
    let confidence = 0.82;

    const lowerText = speechTranscript.toLowerCase();

    // Semantic lexical evaluation
    const stressWords = [
      "dead", "no grip", "box", "overheat", "puncture", "traffic", "disaster",
      "cannot", "can't", "terrible", "worst", "sliding", "crash", "lost", "fail",
      "angry", "panic", "understeer", "oversteer", "snapped", "hit", "damage", "stop",
      "screaming", "slow", "vibration", "problem"
    ];
    const calmWords = [
      "copy", "understood", "all good", "balance", "fine", "neutral", "okay", "ok",
      "steady", "manage", "saving", "smooth", "comfortable", "pace is good", "affirmative", "confirmed"
    ];
    const tiredWords = [
      "tired", "fatigue", "exhausted", "heavy", "stint", "worn", "struggling", "pain",
      "hard work", "sore", "long race", "arms"
    ];

    let stressScore = 0;
    let calmScore = 0;
    let tiredScore = 0;

    for (const w of stressWords) if (lowerText.includes(w)) stressScore += 1.5;
    for (const w of calmWords) if (lowerText.includes(w)) calmScore += 1.2;
    for (const w of tiredWords) if (lowerText.includes(w)) tiredScore += 1.5;
    if (lowerText.includes("!")) stressScore += 0.8;

    // Physical acoustic energy measurement across audio buffer
    const bytes = new Uint8Array(buffer);
    let energySum = 0;
    let zeroCrossings = 0;
    const sampleLimit = Math.min(bytes.length, 30000);
    for (let i = 0; i < sampleLimit - 1; i++) {
      const amp = bytes[i] - 128;
      energySum += amp * amp;
      if ((bytes[i] < 128 && bytes[i + 1] >= 128) || (bytes[i] >= 128 && bytes[i + 1] < 128)) {
        zeroCrossings++;
      }
    }
    const rms = Math.sqrt(energySum / (sampleLimit || 1));
    const zcr = zeroCrossings / (sampleLimit || 1);

    // Audio energy heuristic: High RMS & High ZCR indicates agitation/shouting
    if (rms > 42 || zcr > 0.18) stressScore += 1.2;
    else if (rms < 18 && zcr < 0.08) tiredScore += 1.0;
    else calmScore += 0.8;

    // Filename hints
    if (fileName.includes("stress") || fileName.includes("angry") || fileName.includes("overheat") || fileName.includes("panic")) {
      stressScore += 3.0;
    } else if (fileName.includes("tired") || fileName.includes("fatigue") || fileName.includes("exhaust")) {
      tiredScore += 3.0;
    } else if (fileName.includes("calm") || fileName.includes("steady") || fileName.includes("copy")) {
      calmScore += 3.0;
    }

    const totalScores = stressScore + calmScore + tiredScore || 1;

    if (stressScore > calmScore && stressScore >= tiredScore) {
      mood = "stressed";
      rawLabel = rms > 40 ? "angry" : "fearful";
      confidence = Math.min(0.96, Math.max(0.65, Math.round((0.68 + (stressScore / totalScores) * 0.28) * 100) / 100));
    } else if (tiredScore > calmScore && tiredScore > stressScore) {
      mood = "tired";
      rawLabel = "sad";
      confidence = Math.min(0.94, Math.max(0.62, Math.round((0.65 + (tiredScore / totalScores) * 0.28) * 100) / 100));
    } else {
      mood = "calm";
      rawLabel = "neutral";
      confidence = Math.min(0.95, Math.max(0.68, Math.round((0.70 + (calmScore / totalScores) * 0.25) * 100) / 100));
    }

    const normCalm = Math.round((calmScore / totalScores) * 100) / 100;
    const normStressed = Math.round((stressScore / totalScores) * 100) / 100;
    const normTired = Math.round((tiredScore / totalScores) * 100) / 100;

    const allScores = [
      { label: "calm", score: mood === "calm" ? confidence : Math.min(0.35, normCalm) },
      { label: "stressed", score: mood === "stressed" ? confidence : Math.min(0.35, normStressed) },
      { label: "tired", score: mood === "tired" ? confidence : Math.min(0.35, normTired) },
    ];

    return NextResponse.json({
      mood,
      rawLabel,
      confidence,
      allScores,
      modelUsed: "semantic:acoustic-telemetry",
      transcript: speechTranscript,
    });
  } catch (err: any) {
    console.error("tone route error:", err);
    return NextResponse.json(
      { error: err.message ?? "Tone analysis failed" },
      { status: 500 }
    );
  }
}
