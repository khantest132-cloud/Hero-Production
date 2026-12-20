import { Injectable, InternalServerErrorException } from '@nestjs/common';
import type { GoogleGenAI } from '@google/genai' with { 'resolution-mode': 'import' };

@Injectable()
export class GeminiService {
  private readonly client: Promise<GoogleGenAI>;
  private readonly model: string;

  constructor() {
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured');
    }

    this.client = import('@google/genai').then(
      ({ GoogleGenAI }) => new GoogleGenAI({ apiKey }),
    );
    this.model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
  }

  async ask(prompt: string): Promise<string> {
    try {
      const client = await this.client;
      const response = await client.models.generateContent({
        model: this.model,
        contents: prompt,
      });

      return response.text || 'I could not generate a response.';
    } catch (error) {
      console.error('Gemini request failed:', error);

      throw new InternalServerErrorException(
        'Hero AI is temporarily unavailable. Please try again.',
      );
    }
  }
}