import { readFile } from 'node:fs/promises';

import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';

import type { Usage } from './config.ts';
import {
  ProviderError,
  type AnalysisProvider,
  type AnalysisRequest,
  type AnalysisResponse,
} from './provider.ts';
import { ROLL_ANALYSIS_SCHEMA } from './schema.ts';

/**
 * One request per roll: every frame's 1200px JPEG (the pipeline's own
 * derivative, sent as-is), the roll's film stock and notes, and the
 * owner's instructions. The whole roll in one request is what makes the
 * analysis holistic: the model sees every frame before it answers for any.
 * Streamed, because a 40-frame answer is long.
 */

const RULES = `
You are helping a film photographer turn a roll of lab scans into a
Lightroom Classic editing queue. You see every frame of one roll, labelled
F01, F02, ... in file-name order, which is usually shooting order. You recommend; the photographer edits.

Work in this order:
1. Look at the whole roll first. Decide what is the film stock's intended
   character (its colour palette, contrast, grain) and what is a scanning
   artefact or cast to correct. Grain, the stock's palette, intentional
   softness and unconventional framing are not defects.
2. Propose a roll-wide baseline: the smallest set of slider moves that
   corrects what the scans share. All null if the scans are consistent and
   right.
3. Group frames that share a scene, light or problem into sync groups, so
   one edit can be synced across them in Lightroom. A frame belongs to at
   most one group. Groups may be empty.
4. Then each frame, on top of the baseline and its group.

Categories, one per frame:
- keep_as_scanned: it is right as it is (with the baseline, if any).
- batch_correction: the baseline or a sync group covers it.
- individual_edit: it needs its own attention beyond the batch edits.
- low_priority: weak, redundant or a miss; not worth editing time now.
- standout: one of the roll's best; worth the most care. Use sparingly.
Priority (high, medium, low) is how soon the frame deserves editing time:
a standout that needs work is high; a low_priority frame is low.

Sliders are Lightroom Classic's, as starting points, not exact answers:
Exposure in stops (-5..5, usually within ±1); Temp and Tint are relative
on scanned files (-100..100, not Kelvin); everything else -100..100.
null means leave that slider alone. Prefer small moves; never recommend
noise reduction for grain. Tone curve and HSL only when clearly justified;
otherwise null and []. Straighten in degrees (positive = clockwise), only
for an accidental tilt. Crop only when it clearly strengthens the picture.

Defects: you see a 1200px preview. Dust, hair and scratches are hard to
tell from grain at this size; say so with the confidence level, and don't
list a defect you can't point to.

Write plainly and briefly: each text field one or two sentences. The
explanation says what to change and why, in the photographer's terms.
`.trim();

export function systemPrompt(instructions: string): string {
  return instructions.length === 0
    ? RULES
    : `${RULES}\n\nThe photographer's own guidance, which takes precedence over the defaults above:\n<guidance>\n${instructions}\n</guidance>`;
}

function contextText(request: AnalysisRequest): string {
  const { roll } = request;
  const lines = [
    `Roll ${roll.key} (folder names; not verified facts about place or date).`,
    roll.filmStock
      ? `Film stock, as noted by the photographer: ${roll.filmStock}.`
      : 'Film stock: not noted.',
  ];
  if (roll.notes.trim()) lines.push(`Photographer's note on this roll: ${roll.notes.trim()}`);
  lines.push(`${String(roll.frames.length)} frames follow, each after its label.`);
  return lines.join('\n');
}

function usageOf(usage: Anthropic.Beta.BetaUsage | undefined): Usage {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
  };
}

/** The part of the SDK client used here, so a test can pass a fake. */
export interface StreamingClient {
  readonly beta: {
    readonly messages: {
      stream(
        body: BetaMessageStreamParams,
        options?: { signal?: AbortSignal },
      ): { finalMessage(): Promise<Anthropic.Beta.BetaMessage> };
    };
  };
}

export function createClaudeProvider(client?: StreamingClient): AnalysisProvider {
  // Created on first use, so a server without ANTHROPIC_API_KEY starts
  // fine and only an analysis reports the missing key.
  let resolved: StreamingClient | undefined = client;
  return {
    name: 'anthropic',
    async analyse(request: AnalysisRequest): Promise<AnalysisResponse> {
      const content: Anthropic.Beta.BetaContentBlockParam[] = [
        { type: 'text', text: contextText(request) },
      ];
      for (const [index, frame] of request.roll.frames.entries()) {
        const path = request.imagePaths[index];
        const label = request.labels[index];
        if (path === undefined || label === undefined)
          throw new Error('labels and paths must match frames');
        let data: string;
        try {
          data = (await readFile(path)).toString('base64');
        } catch (cause) {
          throw new ProviderError(
            `${frame.file}: its JPEG derivative is missing (${frame.jpeg.key}). Run pnpm sync.`,
            { retryable: false, cause },
          );
        }
        content.push({ type: 'text', text: `${label} — ${frame.file}` });
        content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
      }
      content.push({
        type: 'text',
        text: `Analyse the roll as a whole first, then answer for every frame: ${request.labels.join(', ')}.`,
      });

      let message: Anthropic.Beta.BetaMessage;
      try {
        resolved ??= new Anthropic();
        message = await resolved.beta.messages
          .stream(
            {
              model: request.config.model,
              max_tokens: 64_000,
              system: systemPrompt(request.config.instructions),
              messages: [{ role: 'user', content }],
              output_config: {
                effort: request.config.effort,
                format: { type: 'json_schema', schema: ROLL_ANALYSIS_SCHEMA },
              },
              // A policy decline is re-run on a fallback model inside the same call.
              betas: ['server-side-fallback-2026-07-01'],
              fallbacks: 'default',
            },
            { signal: request.signal },
          )
          .finalMessage();
      } catch (error) {
        throw apiError(error);
      }

      const usage = usageOf(message.usage);
      if (message.stop_reason === 'refusal') {
        throw new ProviderError('Claude declined to analyse this roll.', {
          retryable: false,
          usage,
          model: message.model,
        });
      }
      if (message.stop_reason === 'max_tokens') {
        throw new ProviderError('The answer ran past the output limit.', {
          retryable: true,
          usage,
          model: message.model,
        });
      }
      const block = message.content.find((entry) => entry.type === 'text');
      if (block === undefined) {
        throw new ProviderError('Claude returned no answer.', {
          retryable: true,
          usage,
          model: message.model,
        });
      }
      try {
        return { json: JSON.parse(block.text), model: message.model, usage };
      } catch (cause) {
        throw new ProviderError('The answer was not valid JSON.', {
          retryable: true,
          usage,
          model: message.model,
          cause,
        });
      }
    },
  };
}

function apiError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof Anthropic.APIUserAbortError) {
    return new ProviderError('Stopped (server shutting down).', { retryable: true, cause: error });
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return new ProviderError(
      'The Anthropic API key was refused. Check ANTHROPIC_API_KEY in .env.',
      {
        retryable: false,
        cause: error,
      },
    );
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(`The API refused this request: ${error.message}`, {
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ProviderError('Rate-limited by the API.', { retryable: true, cause: error });
  }
  if (error instanceof Anthropic.BadRequestError) {
    // Includes an exhausted credit balance; retrying won't help.
    return new ProviderError(`The API rejected the request: ${error.message}`, {
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ProviderError('Could not reach the API.', { retryable: true, cause: error });
  }
  if (error instanceof Anthropic.APIError) {
    return new ProviderError(`The API failed (${String(error.status)}).`, {
      retryable: true,
      cause: error,
    });
  }
  if (error instanceof Error && /api key|apiKey|authentication/i.test(error.message)) {
    return new ProviderError('No Anthropic credentials: set ANTHROPIC_API_KEY in .env.', {
      retryable: false,
      cause: error,
    });
  }
  return new ProviderError(`The request failed: ${String(error)}`, {
    retryable: true,
    cause: error,
  });
}
