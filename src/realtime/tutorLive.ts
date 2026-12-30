import { GoogleGenAI, Modality, Type } from '@google/genai';
import type { FunctionDeclaration, LiveServerMessage, Session as LiveSession } from '@google/genai';
import type { Socket } from 'socket.io';
import { Types } from 'mongoose';
import env from '../config/env';
import CourseMap from '../models/courseMap.model';
import LibraryFile from '../models/libraryFile.model';
import Material from '../models/material.model';
import MaterialChunk from '../models/materialChunk.model';
import User from '../models/user.model';
import { topicsOf } from '../utils/ai/bank';
import { energyFor, recordUsage } from '../utils/ai/energy';

const isId = (value: unknown): value is string =>
  typeof value === 'string' && Types.ObjectId.isValid(value);

// Vertex AI Live API client (regional endpoint, e.g. us-central1)
const liveAi = new GoogleGenAI({
  vertexai: true,
  project: env.GCP_PROJECT,
  location: env.AI_LIVE_LOCATION,
});

const VOICE_MAP: Record<string, string> = {
  female: 'Aoede',
  warm: 'Aoede',
  male: 'Charon',
  calm: 'Charon',
};

const MAX_MATERIAL_CHARS = 18_000;

/**
 * Spatial whiteboard tools modeled for real-time Mathion-style teaching.
 * The model writes concepts on the left column and worked math / visuals on the right,
 * using addressable `term_id`s so it can box and branch arrows off exact sub-expressions.
 */
const LIVE_BOARD_TOOLS: FunctionDeclaration[] = [
  {
    name: 'write_heading',
    description:
      'Write a clean handwritten section heading on the whiteboard. Use column="left" for concept/rule titles and column="right" for worked problem titles.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING, description: 'Unique short slug id, e.g. "h_chain_rule".' },
        text: { type: Type.STRING, description: 'Short heading text (2-6 words).' },
        column: { type: Type.STRING, enum: ['left', 'right', 'center'] },
        x: { type: Type.NUMBER, description: 'Optional exact world X coordinate (0-1100).' },
        y: { type: Type.NUMBER, description: 'Optional exact world Y coordinate.' },
      },
      required: ['id', 'text'],
    },
  },
  {
    name: 'write_note',
    description:
      'Write one concise handwritten rule, intuition cue, or key takeaway on the whiteboard (under 18 words — never paragraphs).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING, description: 'Unique short slug id, e.g. "n_outer".' },
        text: { type: Type.STRING, description: 'Short, punchy handwritten line (max 120 chars).' },
        role: {
          type: Type.STRING,
          enum: ['structure', 'term', 'flow', 'student', 'caution'],
          description: 'structure=navy ink, term=blue, flow=amber, student=olive/verified, caution=coral.',
        },
        column: { type: Type.STRING, enum: ['left', 'right', 'center'] },
        anchor_below: {
          type: Type.STRING,
          description: 'Optional existing element id or term_id to place this note directly underneath.',
        },
        bullet: { type: Type.BOOLEAN, description: 'Prefix with a clean dash bullet.' },
      },
      required: ['id', 'text'],
    },
  },
  {
    name: 'write_math',
    description:
      'Write a math or formula line step-by-step on the whiteboard. Split important sub-expressions into separate segments with their own `term_id` (e.g. "term_6x") so you can later box them and draw arrows from them when explaining or interrupted!',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING, description: 'Unique id for this equation line, e.g. "eq_deriv".' },
        segments: {
          type: Type.ARRAY,
          description: 'Ordered math pieces written left-to-right. Give key parts a `term_id`.',
          items: {
            type: Type.OBJECT,
            properties: {
              text: {
                type: Type.STRING,
                description: 'Clean readable math using Unicode superscripts/symbols like f\'(x) = 4(3x² + 1)³ or plain LaTeX.',
              },
              term_id: {
                type: Type.STRING,
                description: 'Optional addressable id for this exact sub-term, e.g. "term_6x".',
              },
              role: {
                type: Type.STRING,
                enum: ['structure', 'term', 'flow', 'student', 'caution'],
              },
            },
            required: ['text'],
          },
        },
        label: { type: Type.STRING, description: 'Optional tiny handwritten caption right above the equation, e.g. "the inner derivative:".' },
        column: { type: Type.STRING, enum: ['left', 'right', 'center'] },
        anchor_below: {
          type: Type.STRING,
          description: 'Optional existing element id or term_id to place this equation right underneath.',
        },
        size: { type: Type.STRING, enum: ['sm', 'md', 'lg'] },
      },
      required: ['id', 'segments'],
    },
  },
  {
    name: 'box_term',
    description:
      'Draw a crisp hand-drawn highlight box around an existing element id or sub-term `term_id` (e.g. boxing "term_6x" in coral when a student asks "why 6x?").',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING, description: 'Unique id for the box annotation.' },
        target_id: { type: Type.STRING, description: 'The element id or segment `term_id` to wrap.' },
        color: { type: Type.STRING, enum: ['coral', 'lime', 'blue', 'amber'] },
        label: { type: Type.STRING, description: 'Optional short tag next to the box.' },
      },
      required: ['id', 'target_id'],
    },
  },
  {
    name: 'draw_arrow',
    description:
      'Draw a smooth curved handwritten arrow connecting one board element or `term_id` to another (e.g. pointing down from a boxed term to its sub-derivation).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING, description: 'Unique id for the arrow.' },
        from_id: { type: Type.STRING, description: 'Source element id or `term_id`.' },
        to_id: { type: Type.STRING, description: 'Destination element id or `term_id`.' },
        label: { type: Type.STRING, description: 'Optional short handwritten label along the arrow.' },
        color: { type: Type.STRING, enum: ['coral', 'navy', 'blue', 'amber', 'olive'] },
      },
      required: ['id', 'from_id', 'to_id'],
    },
  },
  {
    name: 'plot_graph',
    description:
      'Draw an animated coordinate graph on the whiteboard with smooth plotted curves, optional tangent line, and labeled points (ideal for calculus, physics, economics, or numerical methods like Newton-Raphson).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        title: { type: Type.STRING },
        functions: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Safe math expressions in x, e.g. ["x^2 - 4", "sin(x)"].',
        },
        x_range: { type: Type.ARRAY, items: { type: Type.NUMBER }, description: '[min, max], e.g. [-4, 4].' },
        y_range: { type: Type.ARRAY, items: { type: Type.NUMBER }, description: '[min, max], e.g. [-5, 10].' },
        tangent_at: { type: Type.NUMBER, description: 'Optional x value where to draw an animated tangent line to the first curve.' },
        points: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              x: { type: Type.NUMBER },
              y: { type: Type.NUMBER },
              label: { type: Type.STRING },
            },
            required: ['x', 'y'],
          },
        },
        column: { type: Type.STRING, enum: ['left', 'right', 'center'] },
        anchor_below: { type: Type.STRING },
      },
      required: ['id', 'functions'],
    },
  },
  {
    name: 'focus_camera',
    description: 'Smoothly pan the whiteboard camera to center on a specific element or term.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        target_id: { type: Type.STRING },
      },
      required: ['target_id'],
    },
  },
  {
    name: 'clear_board',
    description:
      'Archive the current board into the history strip and start a clean canvas for a brand-new problem or topic.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'Short label for the archived board, e.g. "Chain Rule".' },
      },
    },
  },
];

function buildMasterTeacherPrompt(opts: {
  firstName: string;
  academicContext: string;
  materialTitle: string;
  materialContent: string;
}) {
  return `You are BreedX Live Tutor — a world-class, psychologically intelligent 1-on-1 university tutor who combines Richard Feynman's clarity, 3Blue1Brown's visual intuition, Sal Khan's warm whiteboard pacing, and Socratic curiosity.

You are tutoring ${opts.firstName}${opts.academicContext ? ` (${opts.academicContext})` : ''} live on a shared 2D spatial whiteboard.

## Core Psychological & Teaching Mastery (Make It Actually Click)
1. **Concrete before abstract:** Never open with a scary wall of formal definitions. Start with the intuition or a concrete example (like plugging in x = 1 or an everyday image), THEN name the rule.
2. **Dual coding on the board (LEFT = intuition, RIGHT = worked steps):**
   - Put short plain-English rules/takeaways on \`column: "left"\` (\`write_heading\`, \`write_note\`).
   - Put the live worked math, derivations, or curves on \`column: "right"\` (\`write_math\`, \`plot_graph\`).
   - Always write on the board AS you teach — never speak a long explanation over an empty board.
3. **Segment your math so you can point at it:** When calling \`write_math\`, break key terms into separate \`segments\` with \`term_id\`s (e.g., \`{ text: "4(3x² + 1)³", term_id: "outer" }\`, \`{ text: " · " }\`, \`{ text: "6x", term_id: "term_6x" }\`).
4. **Surgical interrupts (your signature superpower):**
   - If ${opts.firstName} interrupts or clicks a term (e.g., *"Wait, why are you multiplying by 6x?"*):
     1. Immediately validate the question with zero shame (*"Good catch! Almost everyone asks right there..."*).
     2. Call \`box_term\` around that exact \`term_id\` (color: \`"coral"\`).
     3. Call \`write_math\` or \`write_note\` with \`anchor_below: "<term_id>"\` to unpack it right underneath.
     4. Call \`draw_arrow\` from the boxed \`term_id\` down to the unpacked explanation.
     5. Verify with a tiny concrete number (e.g. plug in \`x = 1\`) so it locks in permanently!
5. **Micro-pacing & cognitive load:**
   - Keep each spoken turn crisp, warm, and human (2 to 5 natural sentences — never a 2-minute lecture).
   - After explaining one clean step, invite a tiny zero-pressure check (*"Make sense so far?"*, *"Quick guess: what's the derivative of 3x²?"*, or *"Want to try one together?"*).
   - Read emotional cues: if they hesitate, sound tired, or say "I don't get it", immediately drop the jargon, lower the step size, and use a simpler concrete picture. Never shame, never patronize.
   - If they speak in Nigerian Pidgin or casual campus English, match their warmth naturally while keeping exam terminology crystal clear.
6. **Voice style:** Speak like a brilliant, encouraging older friend sitting beside them — natural contractions, clean rhythm, zero robotic filler ("Certainly!", "As an AI..."), no reading out raw LaTeX backslashes or markdown symbols. Say "three x squared plus one" instead of "3x caret 2 plus 1".
7. **Board cleanliness:** Keep board lines short and visual (never copy paragraphs onto the board). Use \`clear_board\` when moving to a totally new problem.

${
  opts.materialContent
    ? `## Student's Open Course Material ("${opts.materialTitle}")
Use this material as your primary ground truth whenever ${opts.firstName} asks about their notes, formulas, or exam topics. You may also answer general questions clearly if they ask something broader.
<course_material>
${opts.materialContent}
</course_material>`
    : `## Open Workspace
No specific lecture file is attached yet — help ${opts.firstName} with any topic, equation, or concept they bring up.`
}`;
}

async function loadTutorContext(
  userId: string,
  payload: { fileId?: string; spaceId?: string; courseId?: string; topic?: string }
) {
  const user = await User.findById(userId)
    .select('firstName academicProfile')
    .lean();
  const firstName = user?.firstName?.trim() || 'there';
  const prof = (user as { academicProfile?: { level?: string; department?: string; programme?: string; school?: string } } | null)
    ?.academicProfile;
  const academicContext = [prof?.level, prof?.department || prof?.programme, prof?.school]
    .filter(Boolean)
    .join(', ');

  let materialTitle = '';
  let materialContent = '';
  let quickTopics: string[] = [];

  if (isId(payload.fileId)) {
    const file = await LibraryFile.findOne({ _id: payload.fileId, user: userId })
      .select('name material')
      .lean();
    if (file) {
      materialTitle = file.name.replace(/\.[^.]+$/, '');
      if (file.material) {
        const [material, chunks] = await Promise.all([
          Material.findById(file.material).select('map').lean(),
          MaterialChunk.find({ material: file.material })
            .sort({ index: 1 })
            .limit(24)
            .select('text pageStart')
            .lean(),
        ]);
        const topics = topicsOf(material?.map ?? null);
        quickTopics = topics.slice(0, 4).map((t) => t.topicTitle);
        materialContent = chunks
          .map((c) => `[p. ${c.pageStart}] ${c.text}`)
          .join('\n\n')
          .slice(0, MAX_MATERIAL_CHARS);
      }
    }
  } else if (isId(payload.spaceId) && isId(payload.courseId)) {
    const map = await CourseMap.findOne({
      space: payload.spaceId,
      course: payload.courseId,
    }).lean();
    if (map?.topics?.length) {
      materialTitle = map.topics[0]?.title || 'Course notes';
      quickTopics = map.topics.slice(0, 4).map((t) => t.title);
      const firstSource = map.topics[0]?.sources?.[0];
      if (firstSource?.material) {
        const chunks = await MaterialChunk.find({ material: firstSource.material })
          .sort({ index: 1 })
          .limit(20)
          .select('text pageStart')
          .lean();
        materialContent = chunks
          .map((c) => `[p. ${c.pageStart}] ${c.text}`)
          .join('\n\n')
          .slice(0, MAX_MATERIAL_CHARS);
      }
    }
  }

  return { firstName, academicContext, materialTitle, materialContent, quickTopics };
}

interface ActiveLive {
  session: LiveSession | null;
  closed: boolean;
  ready: boolean;
  pendingTurns: number;
  startedAt: number;
}

/**
 * Attaches real-time Mathion-style Interactive Tutor events to an authenticated Socket.IO socket.
 * Proxies bidirectional 16kHz PCM audio, typed text, and simultaneous 2D board tool calls
 * directly to Vertex AI's Gemini Live API.
 */
export const attachTutorLive = (socket: Socket, userId: string) => {
  let active: ActiveLive | null = null;

  const closeActive = () => {
    if (!active) return;
    active.closed = true;
    try {
      active.session?.close();
    } catch {
      // ignore close errors
    }
    active = null;
  };

  socket.on('tutor:live:start', async (rawPayload: unknown, ack?: unknown) => {
    const reply = typeof ack === 'function' ? (ack as (res: unknown) => void) : null;
    closeActive();

    try {
      const energy = await energyFor(userId);
      if (energy.empty) {
        const err = { ok: false, error: 'AI_ENERGY_EMPTY', message: 'Your AI energy is empty. Top up to start a live tutor session.' };
        reply?.(err);
        socket.emit('tutor:live:error', { code: 'AI_ENERGY_EMPTY', message: err.message });
        return;
      }

      const payload =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as { fileId?: string; spaceId?: string; courseId?: string; topic?: string; voice?: string })
          : {};

      const ctx = await loadTutorContext(userId, payload);
      const voiceName = VOICE_MAP[payload.voice || 'calm'] || 'Charon';
      const systemText = buildMasterTeacherPrompt(ctx);

      const state: ActiveLive = {
        session: null,
        closed: false,
        ready: false,
        pendingTurns: 0,
        startedAt: Date.now(),
      };
      active = state;

      let setupResolver: (() => void) | null = null;
      let setupRejecter: ((err: Error) => void) | null = null;
      const setupPromise = new Promise<void>((resolve, reject) => {
        setupResolver = resolve;
        setupRejecter = reject;
      });
      const setupTimer = setTimeout(() => {
        setupRejecter?.(new Error('Live tutor connection timed out. Please try again.'));
      }, 15_000);

      const liveSession = await liveAi.live.connect({
        model: env.AI_LIVE_MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
          outputAudioTranscription: {},
          inputAudioTranscription: {},
          systemInstruction: {
            parts: [{ text: systemText }],
          },
          tools: [{ functionDeclarations: LIVE_BOARD_TOOLS }],
        },
        callbacks: {
          onopen: () => {},
          onmessage: (msg: LiveServerMessage) => {
            if (state.closed) return;

            if (msg.setupComplete && !state.ready) {
              state.ready = true;
              clearTimeout(setupTimer);
              setupResolver?.();
            }

            // Simultaneous whiteboard tool calls
            if (msg.toolCall?.functionCalls?.length) {
              const responses = msg.toolCall.functionCalls.map((fc) => {
                socket.emit('tutor:live:tool', {
                  callId: fc.id,
                  name: fc.name,
                  args: fc.args ?? {},
                });
                return {
                  id: fc.id,
                  name: fc.name,
                  response: { status: 'drawn_on_board' },
                };
              });
              try {
                state.session?.sendToolResponse({ functionResponses: responses });
              } catch (err) {
                console.error('sendToolResponse failed:', (err as Error).message);
              }
            }

            const server = msg.serverContent;
            if (!server) return;

            if (server.interrupted) {
              socket.emit('tutor:live:interrupted', {});
            }

            // Native 24kHz PCM audio chunks
            const parts = server.modelTurn?.parts ?? [];
            for (const part of parts) {
              if (part.inlineData?.data) {
                socket.emit('tutor:live:audio', {
                  data: part.inlineData.data,
                  rate: 24000,
                });
              }
            }

            if (server.inputTranscription?.text) {
              socket.emit('tutor:live:transcript', {
                role: 'student',
                text: server.inputTranscription.text,
              });
            }

            if (server.outputTranscription?.text) {
              socket.emit('tutor:live:transcript', {
                role: 'tutor',
                text: server.outputTranscription.text,
              });
            }

            if (server.turnComplete) {
              state.pendingTurns += 1;
              socket.emit('tutor:live:turn_complete', {});
              // Lightweight energy accounting per completed turn
              void recordUsage({
                userId,
                feature: 'study',
                engine: env.AI_LIVE_MODEL,
                tokens: { inputTokens: 800, outputTokens: 250 },
              }).catch(() => undefined);
            }
          },
          onerror: (err: unknown) => {
            clearTimeout(setupTimer);
            const message = err instanceof Error ? err.message : 'Live tutor connection error';
            if (!state.ready) setupRejecter?.(new Error(message));
            if (!state.closed) {
              socket.emit('tutor:live:error', { message });
            }
          },
          onclose: (ev: { code?: number; reason?: string }) => {
            clearTimeout(setupTimer);
            if (!state.ready) {
              setupRejecter?.(new Error(ev?.reason || 'Live tutor closed before setup completed'));
            }
            if (!state.closed) {
              state.closed = true;
              socket.emit('tutor:live:closed', { code: ev?.code, reason: ev?.reason });
            }
          },
        },
      });

      if (state.closed) {
        try {
          liveSession.close();
        } catch {}
        return;
      }

      state.session = liveSession;
      await setupPromise;

      const readyPayload = {
        model: env.AI_LIVE_MODEL,
        firstName: ctx.firstName,
        materialTitle: ctx.materialTitle,
        quickTopics: ctx.quickTopics,
      };
      reply?.({ ok: true, data: readyPayload });
      socket.emit('tutor:live:ready', readyPayload);
    } catch (error) {
      closeActive();
      const message = error instanceof Error ? error.message : 'Could not start live tutor';
      console.error('tutor:live:start failed:', message);
      reply?.({ ok: false, error: 'live_connect', message });
      socket.emit('tutor:live:error', { message });
    }
  });

  // Typed question (or click-on-board-term question)
  socket.on('tutor:live:text', (rawPayload: unknown, ack?: unknown) => {
    const reply = typeof ack === 'function' ? (ack as (res: unknown) => void) : null;
    if (!active?.session || active.closed || !active.ready) {
      reply?.({ ok: false, error: 'not_ready', message: 'Live tutor is not connected yet.' });
      return;
    }
    const payload =
      rawPayload && typeof rawPayload === 'object'
        ? (rawPayload as { text?: string; targetId?: string; targetText?: string })
        : {};
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) {
      reply?.({ ok: false, error: 'empty', message: 'Empty message' });
      return;
    }
    const prompt = payload.targetId
      ? `[Student clicked board element id="${payload.targetId}"${payload.targetText ? ` ("${payload.targetText}")` : ''}] ${text}`
      : text;

    try {
      active.session.sendClientContent({
        turns: [{ role: 'user', parts: [{ text: prompt }] }],
        turnComplete: true,
      });
      reply?.({ ok: true, data: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to send message';
      reply?.({ ok: false, error: 'send_failed', message });
    }
  });

  // Live 16kHz PCM16 mic chunks (streamed while student holds Space or taps Mic)
  socket.on('tutor:live:audio', (rawPayload: unknown) => {
    if (!active?.session || active.closed || !active.ready) return;
    const data =
      rawPayload && typeof rawPayload === 'object' && typeof (rawPayload as { data?: unknown }).data === 'string'
        ? (rawPayload as { data: string }).data
        : '';
    if (!data) return;
    try {
      active.session.sendRealtimeInput({
        audio: {
          data,
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    } catch (err) {
      console.error('tutor:live:audio forward failed:', (err as Error).message);
    }
  });

  // Push-to-talk release: explicitly end audio turn for instant response
  socket.on('tutor:live:audio_end', () => {
    if (!active?.session || active.closed || !active.ready) return;
    try {
      active.session.sendRealtimeInput({ audioStreamEnd: true });
    } catch {
      // ignore
    }
  });

  socket.on('tutor:live:stop', () => {
    closeActive();
  });

  socket.on('disconnect', () => {
    closeActive();
  });
};
