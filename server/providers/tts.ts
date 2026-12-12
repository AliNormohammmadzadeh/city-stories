import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';

export interface TtsRequest {
  text: string;
  model: string;
  voice: string;
  instructions?: string;
  signal: AbortSignal;
  /** Key typed into the app for testing; else the server's .env key. */
  apiKey?: string;
}

export interface TtsResult {
  mime: string;
  /** Streamed audio when the provider streams, otherwise one buffer. */
  body: ReadableStream<Uint8Array> | Uint8Array;
}

/** One text-to-speech provider. */
export interface TtsProvider {
  id: string;
  synthesize(req: TtsRequest): Promise<TtsResult>;
}

export const openaiTts: TtsProvider = {
  id: 'openai',
  async synthesize({ text, model, voice, instructions, signal, apiKey }) {
    const client = new OpenAI(apiKey ? { apiKey } : undefined);
    const res = await client.audio.speech.create(
      { model, voice, input: text, instructions, response_format: 'mp3' },
      { signal },
    );
    return { mime: 'audio/mpeg', body: res.body as ReadableStream<Uint8Array> };
  },
};

export const elevenlabsTts: TtsProvider = {
  id: 'elevenlabs',
  async synthesize({ text, model, voice, signal, apiKey }) {
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/stream?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey ?? process.env.ELEVENLABS_API_KEY ?? '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, model_id: model }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return { mime: 'audio/mpeg', body: res.body };
  },
};

export const geminiTts: TtsProvider = {
  id: 'gemini',
  async synthesize({ text, model, voice, instructions, signal, apiKey }) {
    const ai = new GoogleGenAI({ apiKey: apiKey ?? process.env.GEMINI_API_KEY });
    const res = await ai.models.generateContent({
      model,
      contents: instructions ? `${instructions}\n\n${text}` : text,
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        abortSignal: signal,
      },
    });
    const data = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
    if (!data) throw new Error('Gemini returned no audio');
    // Gemini returns raw 16-bit PCM at 24 kHz; wrap it as WAV so browsers can play it.
    return { mime: 'audio/wav', body: pcmToWav(Buffer.from(data, 'base64'), 24000) };
  },
};

export function pcmToWav(pcm: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export const ttsProviders: Record<string, TtsProvider> = {
  openai: openaiTts,
  elevenlabs: elevenlabsTts,
  gemini: geminiTts,
};
