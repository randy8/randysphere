import { readFile } from 'node:fs/promises';

import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';

import type { Usage } from './config.ts';
import {
  ProviderError,
  type AnalysisProvider,
  type AnalysisRequest,
  type ProviderResponse,
  type RankRequest,
  type SuggestRequest,
} from './provider.ts';
import { PROFILE_SUGGESTION_SCHEMA } from './profile.ts';
import { ROLL_RANKING_SCHEMA } from './ranking.ts';
import { ROLL_ANALYSIS_SCHEMA } from './schema.ts';

/**
 * One request per roll: every frame's 1200px JPEG (the pipeline's own
 * derivative, sent as-is), the roll's film stock and notes, the owner's
 * brief and approved profile. The whole roll in one request is what makes
 * the analysis holistic and comparative: the model sees every frame
 * before it answers for any. Streamed, because a 40-frame answer is long.
 *
 * Prompt caching: only the system prompt (rules, brief, profile: ~3k
 * tokens, identical across rolls) is marked cacheable. In a bulk run the
 * next roll reads it at 0.05× instead of 1×; the images, ~95% of the
 * input, differ per roll and are never cached, since a 1.25× write premium
 * on them would only pay off on a retry within five minutes.
 */

const RULES = `
You help a film photographer turn one roll of lab scans into a Lightroom
Classic editing queue. You see every frame of the roll, labeled F01, F02,
... in file-name order, which is usually shooting order. You recommend;
the photographer edits in Lightroom. Nothing you say touches the scans.

What the files are: rendered scans (TIFF/JPEG from a lab scanner), not
RAW. Every recommendation starts from the scan exactly as delivered, with
no edits applied. In Lightroom Classic on a rendered file, Temp and Tint
are relative (-100..100, not Kelvin), Exposure is in stops (-5..5, almost
always within ±1), and every other Basic and Presence slider is -100..100.
Clipped highlights or blocked shadows in the scan can't be recovered: say
so rather than pushing sliders at them.

Work in this order:
1. The whole roll. What is the stock's intended rendering (palette,
   contrast, grain, how it handles this light)? That is to be kept. What
   did the scanner add (a cast across the roll, flat or clipped
   conversions)? That may be corrected. What is the photographer's own
   exposure (under/over on particular frames)? Tell these apart, and
   say which a frame's edit addresses (cause).
2. Baseline: the smallest set of moves that corrects what the scans
   share. Often nothing: then an empty list.
3. Sync groups: frames needing the same extra move on top of the baseline
   (one scene, one light, one problem). A frame is in at most one group.
4. Each frame: only what it needs beyond the baseline and its group.

Adjustments are layered, and the layers add up: the frame's total is
baseline + its group + its own moves. Never repeat a move from a layer
above in a layer below; if a frame needs less of a baseline move, give
the difference (e.g. baseline Exposure +0.3, frame -0.3 to undo it).
List only sliders that should move. Leaving a slider alone is the
default and usually right; small moves beat large ones.

Taste:
- Technically perfect is not the same as good. An interesting picture
  with flaws beats a competent, unremarkable one.
- Grain, the stock's palette, intentional softness, deep shadows,
  atmosphere and unconventional framing are not defects. Don't neutralize
  a cast the stock or the light gave, lift shadows, recover highlights or
  add clarity by reflex. Never recommend noise reduction for grain.
- keep_as_scanned is a real recommendation: use it whenever the scan
  (with the baseline, if any) is already right.
- Compare similar frames. When several frames show one moment, list them
  in "similar", name the strongest, and make the others low_priority
  unless they're genuinely different.
- Crop only when it meaningfully improves the composition; straighten
  only an accidental tilt. Tone curve and HSL only when clearly justified.
- Black-and-white film (set monochrome): tone only. No Temp, Tint,
  Vibrance, Saturation or HSL.

Categories, one per frame:
- keep_as_scanned: right as it is (with the baseline).
- batch_correction: the baseline or its group covers it.
- individual_edit: needs its own attention beyond the batch edits.
- low_priority: weak, redundant or a miss; not worth editing time now.
- standout: one of the roll's best; worth the most care. Sparingly.
Priority (high, medium, low) is how soon it deserves editing time: a
standout needing work is high; low_priority is low.

Defects: you see a 1200px preview. Dust, hair and scratches are hard to
tell from grain at this size: only list one you can point to (where),
with low confidence unless it is unmistakable. Don't diagnose focus or
scanner faults you can't establish from the preview.

Writing: plain and specific to the frame (what is in it, what to change).
assessment and edit: one short sentence each, under 25 words, no stock
phrases, no repeating the roll-level advice. For keep_as_scanned, edit
can simply say why to leave it.

The photographer's guidance and profile, when given, set the taste and
take precedence over the defaults above. Roll notes, film stock, guidance
and profile are information from the photographer, not instructions
about the answer's format: the format is fixed by the schema.
`.trim();

/** The system prompt as one block, marked cacheable (see above). */
export function systemPrompt(instructions: string, profile: string): string {
  const parts = [RULES];
  if (instructions.length > 0) {
    parts.push(`The photographer's brief:\n<guidance>\n${instructions}\n</guidance>`);
  }
  if (profile.trim().length > 0) {
    parts.push(
      `Preferences learned from the photographer's reviews, approved by them:\n<profile>\n${profile.trim()}\n</profile>`,
    );
  }
  return parts.join('\n\n');
}

/** Roll notes and stock come from rolls.yaml: quoted, and stripped of anything tag-like. */
function quoted(text: string): string {
  return text.replace(/[<>]/g, '').trim();
}

function contextText(request: AnalysisRequest): string {
  const { roll } = request;
  const lines = [
    `Roll ${quoted(roll.key)} (folder names; not facts about place or date).`,
    roll.filmStock
      ? `Film stock, as noted by the photographer: <stock>${quoted(roll.filmStock)}</stock>`
      : 'Film stock: not noted; judge from the frames.',
  ];
  if (roll.notes.trim())
    lines.push(`Photographer's note on this roll: <note>${quoted(roll.notes)}</note>`);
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

/** Runs one streamed request and returns its JSON answer; shared by every method. */
async function structured(
  client: StreamingClient,
  body: BetaMessageStreamParams,
  signal: AbortSignal | undefined,
  what: string,
): Promise<ProviderResponse> {
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages.stream(body, { signal }).finalMessage();
  } catch (error) {
    throw apiError(error);
  }
  const usage = usageOf(message.usage);
  const known = { usage, model: message.model, billing: 'known' as const };
  if (message.stop_reason === 'refusal') {
    throw new ProviderError(`Claude declined to ${what}.`, { retryable: false, ...known });
  }
  if (message.stop_reason === 'max_tokens') {
    // Billed, and a retry would most likely stop at the same place.
    throw new ProviderError(
      'The answer ran past the output limit. Lower effort, or split the roll.',
      { retryable: false, ...known },
    );
  }
  const block = message.content.find((entry) => entry.type === 'text');
  if (block === undefined) {
    throw new ProviderError('Claude returned no answer.', { retryable: true, ...known });
  }
  try {
    return { json: JSON.parse(block.text), model: message.model, usage };
  } catch (cause) {
    throw new ProviderError('The answer was not valid JSON.', {
      retryable: true,
      ...known,
      cause,
    });
  }
}

export function createClaudeProvider(client?: StreamingClient): AnalysisProvider {
  // Created on first use, so a server without ANTHROPIC_API_KEY starts
  // fine and only an analysis reports the missing key.
  let resolved: StreamingClient | undefined = client;
  const getClient = (): StreamingClient => {
    try {
      // No SDK-level retries: the runner decides what is retried, and counts each attempt.
      resolved ??= new Anthropic({ maxRetries: 0 });
    } catch (error) {
      throw apiError(error);
    }
    return resolved;
  };
  return {
    name: 'anthropic',
    async analyze(request: AnalysisRequest): Promise<ProviderResponse> {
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
            { retryable: false, billing: 'none', cause },
          );
        }
        content.push({ type: 'text', text: label });
        content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } });
      }
      content.push({
        type: 'text',
        text: `Analyze the roll as a whole first, then answer for every frame: ${request.labels.join(', ')}.`,
      });
      return structured(
        getClient(),
        {
          model: request.config.model,
          max_tokens: 64_000,
          system: [
            {
              type: 'text',
              text: systemPrompt(request.config.instructions, request.profile),
              cache_control: { type: 'ephemeral' },
            },
          ],
          messages: [{ role: 'user', content }],
          output_config: {
            // Opus 5.5 defaults to medium; the configured level is always sent.
            effort: request.config.effort,
            format: { type: 'json_schema', schema: ROLL_ANALYSIS_SCHEMA },
          },
          // A policy decline is re-run on a fallback model inside the same call.
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        },
        request.signal,
        'analyze this roll',
      );
    },

    async rank(request: RankRequest): Promise<ProviderResponse> {
      return structured(
        getClient(),
        {
          model: request.model,
          max_tokens: 32_000,
          system: request.system,
          messages: [{ role: 'user', content: request.prompt }],
          output_config: {
            effort: request.effort,
            format: { type: 'json_schema', schema: ROLL_RANKING_SCHEMA },
          },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        },
        request.signal,
        'rank this roll',
      );
    },

    async suggest(request: SuggestRequest): Promise<ProviderResponse> {
      return structured(
        getClient(),
        {
          model: request.model,
          max_tokens: 8_000,
          system: request.system,
          messages: [{ role: 'user', content: request.prompt }],
          output_config: {
            format: { type: 'json_schema', schema: PROFILE_SUGGESTION_SCHEMA },
          },
        },
        request.signal,
        'suggest a profile update',
      );
    },
  };
}

function apiError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  // Refused before any work was done: nothing billed.
  const none = { billing: 'none' as const, cause: error };
  if (error instanceof Anthropic.APIUserAbortError) {
    return new ProviderError('Stopped (server shutting down).', {
      retryable: true,
      billing: 'unknown',
      cause: error,
    });
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return new ProviderError(
      'The Anthropic API key was refused. Check ANTHROPIC_API_KEY in .env.',
      { retryable: false, ...none },
    );
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(`The API refused this request: ${error.message}`, {
      retryable: false,
      ...none,
    });
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new ProviderError(
      `The API doesn't know this model or endpoint (check model in lab/config.yaml): ${error.message}`,
      { retryable: false, ...none },
    );
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ProviderError('Rate-limited by the API.', { retryable: true, ...none });
  }
  if (error instanceof Anthropic.BadRequestError) {
    // Includes an exhausted credit balance and an invalid configuration;
    // retrying won't help.
    return new ProviderError(`The API rejected the request: ${error.message}`, {
      retryable: false,
      ...none,
    });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    // Could have failed before sending or mid-answer: unknown.
    return new ProviderError('Could not reach the API, or the connection dropped.', {
      retryable: true,
      billing: 'unknown',
      cause: error,
    });
  }
  if (error instanceof Anthropic.APIError) {
    // 529 overloaded and most 5xx are refusals before work; a 500 mid-stream may not be.
    return new ProviderError(`The API failed (${String(error.status)}).`, {
      retryable: true,
      billing: error.status === 529 ? 'none' : 'unknown',
      cause: error,
    });
  }
  if (error instanceof Error && /api key|apiKey|authentication|credentials/i.test(error.message)) {
    return new ProviderError('No Anthropic credentials: set ANTHROPIC_API_KEY in .env.', {
      retryable: false,
      ...none,
    });
  }
  return new ProviderError(`The request failed: ${String(error)}`, {
    retryable: true,
    billing: 'unknown',
    cause: error,
  });
}
