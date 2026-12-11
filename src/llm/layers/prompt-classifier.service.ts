import { Inject, Injectable, Logger } from '@nestjs/common';
import { ROUTING_CONFIG, type RoutingConfig } from '../config/routing.config.js';
import { OpenRouterClient } from '../openrouter.client.js';
import { parseSudoku } from '../../ai/sudoku.js';
import { isGreeting } from '../../ai/greeting.js';
import {
  TASK_TYPES,
  type ClassificationInput,
  type Complexity,
  type PromptClassification,
  type TaskType,
} from '../llm.types.js';

/** Rough token estimate (~3.5 chars/token for Latin text, denser for Devanagari etc.). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) nonAscii++;
  const charsPerToken = nonAscii / text.length > 0.3 ? 2 : 3.5;
  return Math.ceil(text.length / charsPerToken) + 4;
}

interface Rule {
  task: TaskType;
  weight: number;
  pattern: RegExp;
  signal: string;
}

// Grid puzzles: solving one takes careful, checked reasoning, never a quick casual answer
const GRID_PUZZLE = /\b(sudoku|kakuro|nonogram|magic square|n-?queens?)\b/i;

// English + common Hinglish phrasings. Weights: 4 = near-certain, 1 = weak hint.
const RULES: Rule[] = [
  { task: 'casual', weight: 5, signal: 'greeting', pattern: /^\s*(hi+|hello+|hey+|yo|hola|namaste|thanks?|thank you|thx|ok(ay)?|cool|nice|great|good (morning|afternoon|evening|night)|bye|kaise ho|kya haal( hai)?|how are you|sup|hii+)\b(?:[\s,]+(?:there|dude|bro|bhai|buddy|friend|sir|ji|yaar|all|everyone|guys|leogix))?(?:[\s!.?]|🙂|😊|👍)*$/i },

  { task: 'coding', weight: 3, signal: 'write-code', pattern: /\b(write|create|build|implement|generate|make|code)\b.{0,50}\b(code|function|class|component|api|script|program|endpoint|query|regex|hook|app|crud|module|cli|bot)\b/i },
  { task: 'coding', weight: 3, signal: 'hinglish-code', pattern: /\bcode\s+(likho|likh do|do|bana(o|do)?|banake do)\b/i },
  { task: 'coding', weight: 1.5, signal: 'tech-stack', pattern: /\b(javascript|typescript|python|java|c\+\+|c#|golang|rust|php|kotlin|swift|react|next\.?js|node(\.js)?|nestjs|express|django|flask|fastapi|spring|sql|mongodb|postgres(ql)?|prisma|html|css|tailwind|docker|kubernetes|git)\b/i },

  { task: 'debugging', weight: 3, signal: 'error-words', pattern: /\b(error|exception|traceback|stack ?trace|bug|crash(es|ing)?|fail(s|ing|ed)?|not working|doesn'?t work|broken|undefined is not|cannot read|TypeError|SyntaxError|ReferenceError|NullPointer|segfault|ECONNREFUSED|status code \d{3})\b/i },
  { task: 'debugging', weight: 3, signal: 'hinglish-error', pattern: /(error aa raha|kaam nahi kar raha|chal nahi raha|nahi chal raha|issue aa raha|fix karo|theek karo)/i },
  { task: 'debugging', weight: 1.5, signal: 'fix', pattern: /\b(fix|debug|resolve|troubleshoot)\b/i },

  { task: 'mathematical', weight: 3, signal: 'math-words', pattern: /\b(solve|calculate|compute|integral|integrate|derivative|differentiate|equation|probability|matrix|theorem|algebra|geometry|trigonometry|percentage|compound interest|statistics?)\b/i },
  { task: 'mathematical', weight: 2, signal: 'arithmetic', pattern: /\d+(\.\d+)?\s*[-+*/^×÷%]\s*\d+/ },

  { task: 'logical', weight: 3, signal: 'puzzle', pattern: /\b(puzzle|riddle|logic(al)? (question|problem)|deduce|syllogism|brain ?teaser|who is lying|seating arrangement)\b/i },
  { task: 'logical', weight: 4, signal: 'grid-puzzle', pattern: GRID_PUZZLE },

  { task: 'reasoning', weight: 1.5, signal: 'why/tradeoff', pattern: /\b(why|reason(ing)?|step[- ]by[- ]step|think (it )?through|trade-?offs?|pros and cons|should i|evaluate|justify|prove|implications?)\b/i },
  { task: 'reasoning', weight: 1, signal: 'hinglish-why', pattern: /\b(kyu|kyun|kyon)\b/i },

  { task: 'writing', weight: 4, signal: 'write-deliverable', pattern: /\b(write|draft|compose|rewrite|rephrase|proofread|paraphrase|polish)\b.{0,50}\b(email|mail|letter|essay|post|story|poem|blog|article|caption|bio|cover letter|message|speech|application|resume|cv|tweet|description|announcement|script)\b/i },
  { task: 'writing', weight: 4, signal: 'hinglish-write', pattern: /\b(email|mail|letter|application|post|essay|story|caption|message)\b.{0,25}\b(likho|likh do|likhdo|bana do|banao)\b/i },
  { task: 'writing', weight: 3, signal: 'translate', pattern: /\b(translate|translation|in hindi|in english|hindi mein|english mein)\b/i },

  { task: 'summarization', weight: 4, signal: 'summarize', pattern: /\b(summari[sz]e|summary|tl;?dr|key (points|takeaways)|condense|gist)\b/i },
  { task: 'summarization', weight: 3, signal: 'hinglish-summary', pattern: /(short mein (batao|samjhao)|saar (batao|do)|summary (do|batao))/i },

  { task: 'research', weight: 2, signal: 'research-words', pattern: /\b(research|compare|comparison|versus|vs\.?|market (size|analysis)|latest|trends?|sources|citations?|which is better|alternatives? (to|for)|best .{0,20} (for|in) 20\d\d)\b/i },

  { task: 'technical_analysis', weight: 3, signal: 'architecture', pattern: /\b(architecture|scalab(le|ility)|race conditions?|deadlocks?|concurrency|distributed|microservices?|system design|bottlenecks?|performance (issue|problem|tuning)|security (audit|review)|threat model|load balanc\w*|sharding|caching strategy|design (a|the) system|high availability|fault toleran\w*)\b/i },

  { task: 'general', weight: 2, signal: 'question', pattern: /\b(what is|what are|who is|who was|explain|define|meaning of|how does|how do|tell me about|difference between)\b/i },
  { task: 'general', weight: 2, signal: 'hinglish-question', pattern: /(kya (hai|hota|hoti|hote)|samjhao|samjha do|batao|bata do|kaise (kare|karte|hota)|matlab kya)/i },
];

const HIGH_COMPLEXITY = /\b(complex|advanced|scalable|production(-ready)?|enterprise|distributed|optimi[sz](e|ation)|race conditions?|concurrency|architecture|end-to-end|full[- ]stack|in[- ]depth|detailed|comprehensive|prove|rigorous|from scratch|multi-?tenant|real-?time)\b/gi;
const HIGH_ACCURACY = /\b(accurate|exact(ly)?|precise|correct(ly)?|production|legal|medical|financial|tax|compliance|critical|security)\b/i;
const SHORT_ANSWER = /\b(short|brief(ly)?|one (line|word)|in a sentence|quick(ly)?|tl;?dr|ek line|chhota)\b/i;
const LONG_ANSWER = /\b(detailed|in[- ]depth|complete|full|comprehensive|step[- ]by[- ]step|poora|pura|detail mein)\b/i;
const WHOLE_THING = /\b(full|complete|entire|whole|poora|pura|saara|end-to-end)\b.{0,30}\b(app|application|api|website|site|project|system|backend|frontend|platform|dashboard|course|plan|book|report)\b/i;
const FEATURE_PARTS = /\b(auth(?:entication)?|login|signup|sign up|tests?|testing|docs|documentation|database|db|payments?|deploy(?:ment)?|dashboard|admin panel|notifications?|search|crud|api|ui|frontend|backend|caching|logging)\b/gi;
const FOLLOW_UP =/\b(it|this|that|above|same|again|more|also|isko|ise|isme|yeh|ye|wo|usko|aur|phir se)\b/i;
// A reply that only agrees or says go on ("yes", "haan", "ok do it", "proceed"): it carries on the
// previous request, so it gets that request's type (on its own, "yes" looks like small talk)
const CONFIRMATION =
  /^\s*(?:yes|yeah|yea|yep|yup|yess+|ya|y|sure|ok|okay|okk+|k|haa?n?|han|ha+|hn|ji|ji haan?|bilkul|theek hai|thik hai|thik h|sahi hai|correct|right|proceed|go ahead|go on|continue|carry on|do it|please do|kar do|kardo|karo|chalo|start|solve it|solve karo|haan karo|haan kar do)(?:[\s,.!]+(?:please|pls|plz|bhai|ji|sir|go ahead|proceed|kar do|karo|do it|solve it|continue|yes|haan))*[\s.!]*$/i;
// A confirmation that asks for action even when Leo asked nothing ("ok do it", "haan karo")
const CONFIRM_ACTION = /\b(?:proceed|go ahead|go on|continue|carry on|do it|please do|kar do|kardo|karo|chalo|start|solve)\b/i;

const RANK: Record<Complexity, number> = { low: 0, medium: 1, high: 2 };
const maxComplexity = (a: Complexity, b: Complexity): Complexity => (RANK[a] >= RANK[b] ? a : b);

interface RuleResult {
  taskType: TaskType;
  confidence: number;
  complexity: Complexity;
  signals: string[];
}

@Injectable()
export class PromptClassifierService {
  private readonly logger = new Logger(PromptClassifierService.name);

  constructor(
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
    private readonly client: OpenRouterClient,
  ) {}

  /** Deterministic classification of a single prompt. No network calls. */
  classifyByRules(prompt: string): RuleResult {
    const scores = new Map<TaskType, number>();
    const signals: string[] = [];
    for (const rule of RULES) {
      if (rule.pattern.test(prompt)) {
        scores.set(rule.task, (scores.get(rule.task) ?? 0) + rule.weight);
        signals.push(rule.signal);
      }
    }

    // The greetings chat answers with its short prompt ("kese ho", "hi leo kaise ho"): casual for
    // sure, so they never cost a call to the classifier model
    if (!signals.includes('greeting') && isGreeting(prompt)) {
      scores.set('casual', (scores.get('casual') ?? 0) + 5);
      signals.push('greeting');
    }

    // A 9x9 puzzle pasted as rows of digits and dots, without the word "sudoku"
    if (parseSudoku(prompt)) {
      scores.set('logical', (scores.get('logical') ?? 0) + 4);
      signals.push('sudoku-grid');
    }

    const hasCodeBlock = /```[\s\S]*```/.test(prompt) || /^( {4}|\t)\S.*\n( {4}|\t)\S/m.test(prompt);
    if (hasCodeBlock) {
      signals.push('code-block');
      // Pasted code + error words = debugging; pasted code alone = coding question
      if (scores.has('debugging')) scores.set('debugging', (scores.get('debugging') ?? 0) + 2);
      else scores.set('coding', (scores.get('coding') ?? 0) + 2);
    }

    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
    let [taskType, top] = ranked[0] ?? (['general', 0] as [TaskType, number]);
    const second = ranked[1]?.[1] ?? 0;

    // A greeting buried in a longer request is not casual
    if (taskType === 'casual' && ranked.length > 1) [taskType, top] = ranked[1];

    let confidence = top >= 4 ? 0.9 : top >= 3 ? 0.8 : top >= 2 ? 0.65 : top > 0 ? 0.5 : 0.35;
    if (ranked.length > 1 && top - second < 1 && ranked[1][0] !== taskType) confidence -= 0.15;

    return {
      taskType,
      confidence: Math.max(0.1, Math.min(1, confidence)),
      complexity: this.detectComplexity(prompt, taskType, hasCodeBlock),
      signals,
    };
  }

  private detectComplexity(prompt: string, taskType: TaskType, hasCodeBlock: boolean): Complexity {
    if (taskType === 'casual') return 'low';
    const tokens = estimateTokens(prompt);
    let points = 0;
    if (tokens > 1500) points += 3;
    else if (tokens > 400) points += 2;
    else if (tokens > 120) points += 1;

    if (hasCodeBlock) {
      const codeLines = (prompt.match(/```[\s\S]*?```/g) ?? []).join('\n').split('\n').length;
      if (codeLines > 80) points += 2;
      else if (codeLines > 20) points += 1;
    }

    points += Math.min(3, (prompt.match(HIGH_COMPLEXITY) ?? []).length);

    const requirementLines = prompt.split('\n').filter((l) => /^\s*([-*•]|\d+[.)])\s+/.test(l)).length;
    if (requirementLines >= 6) points += 2;
    else if (requirementLines >= 3) points += 1;

    if (taskType === 'technical_analysis') points += 1;
    // Grid puzzles need careful step-by-step solving: at least medium, so a thinking model gets them
    if (GRID_PUZZLE.test(prompt) || parseSudoku(prompt)) points += 2;

    // Building a whole thing with many parts ("a full REST API with auth, tests and docs") is
    // bigger than its few words suggest
    if (WHOLE_THING.test(prompt)) points += 1;
    const parts = new Set((prompt.toLowerCase().match(FEATURE_PARTS) ?? []).map((p) => p.replace(/\s+/g, ' ')));
    if (parts.size >= 3) points += 2;
    else if (parts.size === 2) points += 1;

    if (tokens < 15 && points === 0) return 'low';
    return points >= 4 ? 'high' : points >= 2 ? 'medium' : 'low';
  }

  private estimateOutputTokens(prompt: string, taskType: TaskType, complexity: Complexity) {
    let estimate = this.config.outputTokenEstimates[taskType][complexity];
    if (SHORT_ANSWER.test(prompt)) estimate *= 0.4;
    else if (LONG_ANSWER.test(prompt)) estimate *= 1.5;
    return Math.round(estimate);
  }

  private finalize(
    prompt: string,
    input: ClassificationInput,
    base: { taskType: TaskType; complexity: Complexity; confidence: number; signals: string[] },
    method: PromptClassification['method'],
    overrides: Partial<Pick<PromptClassification, 'reasoningRequired' | 'accuracyRequirement' | 'needsWebSearch'>> = {},
  ): PromptClassification {
    const { taskType, complexity } = base;
    const estimatedInputTokens =
      input.systemPromptTokens + input.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
    const codingRequired = taskType === 'coding' || taskType === 'debugging' || base.signals.includes('code-block');
    const responseFormat = /\bjson\b/i.test(prompt)
      ? 'json'
      : /\b(table|csv|yaml|tabular)\b/i.test(prompt)
        ? 'structured'
        : codingRequired
          ? 'code'
          : 'text';

    return {
      taskType,
      complexity,
      ...(overrides.needsWebSearch ? { needsWebSearch: true } : {}),
      reasoningRequired:
        overrides.reasoningRequired ??
        (['logical', 'reasoning', 'mathematical', 'technical_analysis'].includes(taskType) ||
          (complexity === 'high' && codingRequired)),
      codingRequired,
      contextRequirement: estimatedInputTokens > 64_000 ? 'large' : estimatedInputTokens > 8_000 ? 'medium' : 'small',
      accuracyRequirement:
        overrides.accuracyRequirement ??
        (HIGH_ACCURACY.test(prompt) ||
        ((taskType === 'mathematical' || taskType === 'debugging') && complexity !== 'low')
          ? 'high'
          : 'normal'),
      responseFormat,
      multimodalRequired: false, // no image attachments in chat yet
      confidence: Number(base.confidence.toFixed(2)),
      estimatedInputTokens,
      estimatedOutputTokens: this.estimateOutputTokens(prompt, taskType, complexity),
      method,
      signals: base.signals,
    };
  }

  /** Layer 1 entry point. Makes at most one cheap LLM call, and only for ambiguous prompts. */
  async classify(input: ClassificationInput, requestId: string): Promise<PromptClassification> {
    const prompt = input.messages[input.messages.length - 1]?.content ?? '';
    const previousUser = [...input.messages].slice(0, -1).reverse().find((m) => m.role === 'user');
    const lastAssistant = [...input.messages].reverse().find((m) => m.role === 'assistant');

    // "yes" / "haan" / "proceed" after Leo asked something (or "ok do it"): the previous request
    // goes on, with its type and complexity. On its own "yes" looked like small talk, so a Sudoku
    // the user had confirmed went to a casual model and came back wrong (Dec 2026)
    if (previousUser && CONFIRMATION.test(prompt) && (lastAssistant?.content.slice(-400).includes('?') || CONFIRM_ACTION.test(prompt))) {
      const prev = this.classifyByRules(previousUser.content);
      if (prev.taskType !== 'casual' && prev.confidence >= this.config.classifier.confidenceThreshold) {
        return this.finalize(previousUser.content, input, { ...prev, signals: [...prev.signals, 'confirms-previous-request'] }, 'rules+context');
      }
      // Rules unsure what that request was: the decider model reads the request, not the "yes" (which
      // it called small talk: "ya sure" in a long planning chat went to a casual model, Dec 2026)
      if (prev.confidence < this.config.classifier.confidenceThreshold && this.config.classifier.llmEnabled && this.client.isConfigured()) {
        const llm = await this.classifyWithLlm(previousUser.content, requestId);
        if (llm && llm.taskType !== 'casual') {
          return this.finalize(
            previousUser.content,
            input,
            { taskType: llm.taskType, complexity: llm.complexity, confidence: 0.75, signals: [...prev.signals, 'confirms-previous-request', 'llm'] },
            'llm',
            { reasoningRequired: llm.reasoningRequired, accuracyRequirement: llm.accuracyRequirement, needsWebSearch: llm.needsWebSearch },
          );
        }
      }
    }

    let result = this.classifyByRules(prompt);
    let method: PromptClassification['method'] = 'rules';

    // Short follow-ups ("isko optimize karo", "make it shorter") inherit the conversation's task
    if (result.confidence < this.config.classifier.confidenceThreshold && estimateTokens(prompt) < 40) {
      if (previousUser) {
        const prev = this.classifyByRules(previousUser.content);
        if (prev.taskType !== 'casual' && prev.confidence > result.confidence && FOLLOW_UP.test(prompt)) {
          result = {
            taskType: prev.taskType,
            complexity: maxComplexity(prev.complexity, result.complexity),
            confidence: prev.confidence * 0.85,
            signals: [...result.signals, 'inherited-from-context'],
          };
          method = 'rules+context';
        }
      }
      if (method === 'rules' && lastAssistant && /```/.test(lastAssistant.content) && FOLLOW_UP.test(prompt)) {
        result = { ...result, taskType: 'coding', confidence: 0.6, signals: [...result.signals, 'follow-up-on-code'] };
        method = 'rules+context';
      }
    }

    if (result.confidence >= this.config.classifier.confidenceThreshold) {
      return this.finalize(prompt, input, result, method);
    }

    // Rules are not sure: ask a cheap model once (bounded tokens + timeout), else fall back
    if (this.config.classifier.llmEnabled && this.client.isConfigured()) {
      // The turns before it, so "yes", "haan" or "same for the other one" are read as what they continue
      const context = [
        previousUser ? `User: ${previousUser.content.replace(/\s+/g, ' ').slice(0, 600)}` : '',
        lastAssistant ? `Assistant: ${lastAssistant.content.replace(/\s+/g, ' ').slice(-600)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const llm = await this.classifyWithLlm(prompt, requestId, context);
      if (llm) {
        return this.finalize(
          prompt,
          input,
          { taskType: llm.taskType, complexity: llm.complexity, confidence: 0.75, signals: [...result.signals, 'llm'] },
          'llm',
          { reasoningRequired: llm.reasoningRequired, accuracyRequirement: llm.accuracyRequirement, needsWebSearch: llm.needsWebSearch },
        );
      }
    }

    // Fallback policy: keep the rules' best guess (defaults to general / detected complexity)
    return this.finalize(prompt, input, result, 'fallback');
  }

  private async classifyWithLlm(prompt: string, requestId: string, context = '') {
    const { llmModel, timeoutMs, maxTokens } = this.config.classifier;
    try {
      const res = await this.client.complete({
        requestId: `${requestId}:classify`,
        model: llmModel,
        maxTokens,
        temperature: 0,
        jsonMode: true,
        timeoutMs,
        messages: [
          {
            role: 'system',
            content:
              `Classify the user's request for routing. Reply with JSON only: ` +
              `{"task_type": one of ${JSON.stringify(TASK_TYPES)}, "complexity": "low"|"medium"|"high", ` +
              `"reasoning_required": boolean, "accuracy_requirement": "normal"|"high", "needs_web_search": boolean}. ` +
              `The request may be in English, Hinglish or Hindi. complexity: low = quick question or small task, ` +
              `medium = multi-step explanation, plan or moderate code, high = deep analysis, long or tricky code, hard reasoning. ` +
              `needs_web_search = true only if a good answer needs current or fast-changing facts (news, prices, scores, ` +
              `weather, recent events, latest versions); false for general knowledge, writing, coding, advice. ` +
              `Classify the LAST message. A short reply that agrees or asks to go on ("yes", "haan", "ok do it", "proceed") ` +
              `or refers back ("same for this", "aur?") continues the earlier request: classify it as that request. ` +
              `Puzzles such as Sudoku are logical with at least medium complexity.`,
          },
          {
            role: 'user',
            content: context
              ? `Earlier in the conversation (context only):\n${context}\n\nLAST message to classify:\n${prompt.slice(0, 2000)}`
              : prompt.slice(0, 2000),
          },
        ],
      });
      const parsed = JSON.parse(res.content.replace(/^```(json)?|```$/g, '').trim());
      if (!TASK_TYPES.includes(parsed.task_type) || !['low', 'medium', 'high'].includes(parsed.complexity)) {
        return null;
      }
      return {
        taskType: parsed.task_type as TaskType,
        complexity: parsed.complexity as Complexity,
        reasoningRequired: !!parsed.reasoning_required,
        accuracyRequirement: parsed.accuracy_requirement === 'high' ? ('high' as const) : ('normal' as const),
        needsWebSearch: parsed.needs_web_search === true,
      };
    } catch (err: any) {
      this.logger.warn(`[${requestId}] LLM classifier failed (${err?.message}); using rules fallback`);
      return null;
    }
  }
}
