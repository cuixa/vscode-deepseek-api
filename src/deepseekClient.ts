import { ExtensionConfig } from './config';
import { CompletionContext } from './contextBuilder';

import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface DeepSeekClient {
  complete(context: CompletionContext, signal: AbortSignal): Promise<string>;
  generateCommitMessage(diff: string, signal: AbortSignal): Promise<string>;
  answerSelection(context: SelectionQuestionContext, signal: AbortSignal): Promise<string>;
}

export interface SelectionQuestionContext {
  fileName: string;
  languageId: string;
  selectedText: string;
  question: string;
}

interface CompletionChoice {
  delta?: { content?: string };
  text?: string;
  finish_reason?: string;
  message?: {
    content?: string | null;
    reasoning_content?: string | null;
  };
}

interface CompletionResponse {
  model?: string;
  choices?: CompletionChoice[];
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

export class HttpDeepSeekClient implements DeepSeekClient {
  private static readonly fimCooldownUntil = new Map<string, number>();

  private static readonly retryAfter = new Map<string, number>();

  public constructor(private readonly config: ExtensionConfig, private readonly output: { appendLine(message: string): void }) {}

  public async complete(context: CompletionContext, signal: AbortSignal): Promise<string> {
    const fimCooldownKey = this.createFimCooldownKey();
    if (HttpDeepSeekClient.isFimCoolingDown(fimCooldownKey)) {
      return this.completeWithChat(context, signal);
    }

    try {
      return await this.completeWithFim(context, signal);
    } catch (error) {
      if (signal.aborted || !(error instanceof ApiError) ||
          !([404, 405, 501].includes(error.status) ||
            ([400, 422].includes(error.status) && /(?:fim|completion).*not supported|does not support.*(?:fim|completion)/i.test(error.message)))) {
        throw error;
      }

      this.output.appendLine('FIM unavailable; switching to Chat.');
      this.coolDownFim(fimCooldownKey);
      return this.completeWithChat(context, signal);
    }
  }

  public async generateCommitMessage(diff: string, signal: AbortSignal): Promise<string> {
    const body = {
      model: this.config.commitMessageModel,
      thinking: {
        type: 'disabled'
      },
      messages: [
        {
          role: 'system',
          content: [
            'You write concise Git commit messages from staged diffs.',
            'Return exactly one commit message.',
            'Use Conventional Commits format when possible, such as feat:, fix:, docs:, refactor:, test:, chore:, or build:.',
            'Keep the commit type and optional scope in English, for example feat(api): or chore:.',
            'The summary after the colon must be Simplified Chinese.',
            'Only keep English words in the summary when they are necessary identifiers, APIs, package names, commands, or file names.',
            'Keep it under 72 characters.',
            'Do not wrap the answer in Markdown.',
            'Do not add explanations.'
          ].join('\n')
        },
        {
          role: 'user',
          content: [
            'Staged diff:',
            '```diff',
            diff,
            '```'
          ].join('\n')
        }
      ],
      max_tokens: 80,
      temperature: 0.2
    };

    const data = await this.post(`${this.config.chatBaseUrl}/chat/completions`, body, signal);
    const text = data.choices?.[0]?.message?.content;
    if (!text?.trim() || data.choices?.[0]?.finish_reason !== 'stop') {
      throw new Error(`DeepSeek commit message generation did not complete. ${summarizeResponse(data)}`);
    }
    return text;
  }

  public async answerSelection(context: SelectionQuestionContext, signal: AbortSignal, onText: (answer: string) => void = () => {}): Promise<string> {
    const body = {
      model: this.config.model,
      thinking: {
        type: 'disabled'
      },
      messages: [
        {
          role: 'system',
          content: [
            'You are a helpful assistant answering questions about selected code or text.',
            'Use the selection as the primary source of context.',
            'Be accurate and concise, and include code examples only when they help answer the question.',
            'Reply in the same language as the user question unless the user asks otherwise.'
          ].join('\n')
        },
        {
          role: 'user',
          content: [
            `File: ${context.fileName}`,
            `Language: ${context.languageId}`,
            'Selected text:',
            '```',
            context.selectedText,
            '```',
            'Question:',
            context.question
          ].join('\n')
        }
      ],
      stream: true,
      max_tokens: this.config.selectionQuestionMaxTokens,
      temperature: this.config.temperature
    };

    const started = Date.now();
    const response = await this.request(this.config.chatBaseUrl + '/chat/completions', body, signal);
    if (!response.body) throw new Error('Missing answer stream.');
    const stream = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let answer = '';
    let reason: string | undefined;
    let model = body.model;
    try {
      for await (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') break;
        const chunk: CompletionResponse = JSON.parse(payload);
        if (chunk.error) throw new Error(chunk.error.message || 'Answer stream failed.');
        model = chunk.model || model;
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) reason = choice.finish_reason;
        if (choice?.delta?.content) {
          answer += choice.delta.content;
          onText(answer);
        }
      }
    } finally {
      lines.close();
      stream.destroy();
      this.log('Chat selection', model, started, reason);
    }
    if (!answer.trim() || (reason !== 'stop' && reason !== 'length')) {
      throw new Error('Answer incomplete: ' + (reason || 'stream disconnected'));
    }
    return reason === 'length' ? answer + '\n\n_(Answer truncated.)_' : answer;
  }

  private async completeWithFim(context: CompletionContext, signal: AbortSignal): Promise<string> {
    const body = {
      model: this.config.model,
      prompt: context.prefix,
      suffix: context.suffix,
      max_tokens: this.config.maxTokens,
      temperature: this.config.temperature,
      stop: this.validStop()
    };

    const data = await this.post(`${this.config.baseUrl}/completions`, body, signal);
    return data.choices?.[0]?.text ?? '';
  }

  private async completeWithChat(context: CompletionContext, signal: AbortSignal): Promise<string> {
    const body = {
      model: this.config.model,
      thinking: { type: 'disabled' },
      messages: [
        {
          role: 'system',
          content: [
            'You are a code completion engine.',
            'Return only the code that should be inserted at the cursor.',
            'Do not explain.',
            'Do not wrap the answer in Markdown.'
          ].join('\n')
        },
        {
          role: 'user',
          content: [
            `Language: ${context.languageId}`,
            `File: ${context.fileName}`,
            'Prefix:',
            '```',
            context.prefix,
            '```',
            'Suffix:',
            '```',
            context.suffix,
            '```'
          ].join('\n')
        }
      ],
      max_tokens: this.config.maxTokens,
      temperature: this.config.temperature,
      stop: this.validStop()
    };

    const data = await this.post(`${this.config.chatBaseUrl}/chat/completions`, body, signal);
    const text = data.choices?.[0]?.message?.content;
    if (!text) {
      throw new Error('DeepSeek chat fallback returned no completion text.');
    }
    return text;
  }

  private validStop(): string[] | undefined {
    const stop = this.config.stop;
    if (!Array.isArray(stop) || stop.length > 16) throw new Error('stop must contain at most 16 strings.');
    for (const [index, value] of stop.entries()) {
      if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 512) {
        throw new Error('Invalid stop sequence #' + (index + 1) + ': expected 1–512 UTF-8 bytes.');
      }
    }
    return stop.length ? stop : undefined;
  }

  private createFimCooldownKey(): string {
    return [
      this.config.baseUrl,
      this.config.chatBaseUrl,
      this.config.model
    ].join('|');
  }

  private coolDownFim(key: string): void {
    if (this.config.fimFallbackCooldownMs <= 0) {
      return;
    }

    HttpDeepSeekClient.fimCooldownUntil.set(key, Date.now() + this.config.fimFallbackCooldownMs);
  }

  private static isFimCoolingDown(key: string): boolean {
    const cooldownUntil = HttpDeepSeekClient.fimCooldownUntil.get(key);
    if (!cooldownUntil) {
      return false;
    }

    if (cooldownUntil <= Date.now()) {
      HttpDeepSeekClient.fimCooldownUntil.delete(key);
      return false;
    }

    return true;
  }

  private async post(url: string, body: { model: string }, signal: AbortSignal): Promise<CompletionResponse> {
    const started = Date.now();
    const response = await this.request(url, body, signal);
    const data = await response.json() as CompletionResponse;
    const reason = data.choices?.[0]?.finish_reason;
    this.log(url.endsWith('/chat/completions') ? 'Chat' : 'FIM', data.model || body.model, started, reason);
    if (reason !== 'stop' && reason !== 'length') throw new Error('Generation interrupted: ' + summarizeResponse(data));
    return data;
  }

  private log(route: string, model: string, started: number, reason?: string): void {
    this.output.appendLine([route, model, Date.now() - started + 'ms', 'finish=' + (reason || 'unknown')].join(' '));
  }

  private async request(url: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const origin = new URL(url).origin;
    if ((HttpDeepSeekClient.retryAfter.get(origin) || 0) > Date.now()) {
      throw new ApiError(429, 'DeepSeek rate limit: waiting before sending more requests.');
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal
    });

    if (!response.ok) {
      const data = parseJson(await response.text());
      const hint = response.status === 401 ? ' Check your API key.' : response.status === 402 ? ' Check your balance.' : '';
      if (response.status === 429) {
        const header = response.headers.get('retry-after');
        const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header || '') - Date.now();
        HttpDeepSeekClient.retryAfter.set(origin, Date.now() + (delay > 0 ? delay : 30000));
      }
      throw new ApiError(response.status, 'DeepSeek HTTP ' + response.status + ': ' + (data.error?.message || response.statusText) + hint);
    }
    return response;
  }
}

function parseJson(text: string): CompletionResponse {
  try {
    return JSON.parse(text) as CompletionResponse;
  } catch {
    return {};
  }
}

function summarizeResponse(data: CompletionResponse): string {
  const choice = data.choices?.[0];
  const parts = [
    choice?.finish_reason ? `finish_reason=${choice.finish_reason}` : undefined,
    choice?.message?.reasoning_content ? 'reasoning_content=present' : undefined,
    data.error?.message ? `error=${data.error.message}` : undefined
  ].filter(Boolean);

  return parts.length > 0 ? parts.join(', ') : 'No choices were returned.';
}
