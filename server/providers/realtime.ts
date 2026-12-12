import OpenAI from 'openai';

export interface RealtimeSessionRequest {
  model: string;
  voice: string;
  instructions: string;
  apiKey?: string;
}

/** What the browser needs to open a live voice connection directly with the provider. */
export interface RealtimeSession {
  provider: string;
  model: string;
  /** Short-lived key, safe to hand to the browser. */
  clientSecret: string;
  transport: 'webrtc';
  /** Where the browser posts its WebRTC offer. */
  sdpUrl: string;
}

export interface RealtimeProvider {
  id: string;
  createSession(req: RealtimeSessionRequest): Promise<RealtimeSession>;
}

export const openaiRealtime: RealtimeProvider = {
  id: 'openai',
  async createSession({ model, voice, instructions, apiKey }) {
    const client = new OpenAI(apiKey ? { apiKey } : undefined);
    const secret = await client.realtime.clientSecrets.create({
      session: { type: 'realtime', model, instructions, audio: { output: { voice } } },
    });
    return {
      provider: 'openai',
      model,
      clientSecret: secret.value,
      transport: 'webrtc',
      sdpUrl: 'https://api.openai.com/v1/realtime/calls',
    };
  },
};

export const realtimeProviders: Record<string, RealtimeProvider> = {
  openai: openaiRealtime,
};
