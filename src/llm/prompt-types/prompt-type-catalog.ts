/**
 * Text prompt types and the five models that answer each one best.
 *
 * This file is the source of the `prompt_types` / `prompt_type_models` tables: on startup
 * PromptTypeService writes changed entries to the database and embeds their name, description
 * and examples (pgvector). For each prompt, the closest types are found and their percentages
 * combined; the router then picks the highest-percentage model the user's plan, the request's
 * complexity and its needs (images, context size) allow.
 *
 * Rules (checked by prompt-type-catalog.spec.ts):
 * - five different models from the text catalog (model-catalog.ts), best first
 * - percentages add up to 100
 * - at least two economy models, so guests and simple requests always have a match
 * - "Image + text" only lists models that can read images
 * - small talk and simple questions (casual, normal, Q&A, short answer, casual / friendly tone,
 *   voice) put the cheapest good models first: a pricier model doesn't answer "hi" any better
 *
 * Examples matter most for matching: real prompts, in English and Hinglish, the way users type.
 */

export interface PromptTypeModelWeight {
  id: string;
  // Percent
  weight: number;
}

export interface PromptTypeSpec {
  // Number in the catalog (stable: it is the database id)
  id: number;
  family: string;
  name: string;
  description: string;
  examples: string[];
  models: PromptTypeModelWeight[];
}

// Text models (ids from model-catalog.ts)
const OSS_20B = 'openai/gpt-oss-20b'; // economy
const OSS_120B = 'openai/gpt-oss-120b'; // economy
const QWEN_FLASH = 'qwen/qwen3.7-flash'; // economy
const QWEN_CODER = 'qwen/qwen3-coder-30b-a3b-instruct'; // economy
const GEMINI_LITE = 'google/gemini-2.5-flash-lite'; // economy, reads images
const HAIKU = 'anthropic/claude-haiku-5.5'; // economy, reads images
const DEEPSEEK_V3 = 'deepseek/deepseek-v3.2'; // economy
const GPT5_MINI = 'openai/gpt-5-mini'; // standard, reads images
const KIMI = 'moonshotai/kimi-k2.6'; // standard, reads images
const DEEPSEEK_V4_PRO = 'deepseek/deepseek-v4-pro'; // standard, thinking
const SONNET = 'anthropic/claude-sonnet-5.5'; // premium, reads images
const GPT6 = 'openai/gpt-6-sol'; // premium, thinking

const top = (...pairs: [string, number][]): PromptTypeModelWeight[] => pairs.map(([id, weight]) => ({ id, weight }));

// The ids the router adds on its own: uploaded images / documents in the request
export const IMAGE_TEXT_TYPE_ID = 50;
export const DOCUMENT_TYPE_ID = 49;

export const PROMPT_TYPES: PromptTypeSpec[] = [
  // ---------- Interaction mode ----------
  {
    id: 1,
    family: 'Interaction mode',
    name: 'Casual / chat prompt',
    description: 'Small talk and light chat: greetings, how are you, jokes, chit-chat with no real task.',
    examples: ['hi bhai kaise ho', 'hey whatsup, kya chal raha hai', 'good morning! aaj ka din kaisa hai', 'tell me a joke'],
    models: top([OSS_120B, 30], [OSS_20B, 24], [QWEN_FLASH, 20], [GEMINI_LITE, 16], [HAIKU, 10]),
  },
  {
    id: 2,
    family: 'Interaction mode',
    name: 'Normal (direct) prompt',
    description: 'A plain, direct request or question without special instructions or format.',
    examples: ['what is the capital of Australia', 'photosynthesis kya hota hai', 'best time to visit Goa', 'difference between RAM and ROM'],
    models: top([OSS_120B, 30], [QWEN_FLASH, 22], [DEEPSEEK_V3, 18], [OSS_20B, 16], [HAIKU, 14]),
  },
  {
    id: 3,
    family: 'Interaction mode',
    name: 'Instruction prompt',
    description: 'A clear instruction telling the assistant exactly what to do, often with several requirements.',
    examples: [
      'Write a product description for my shoes in 3 lines, mention comfort and price',
      'is paragraph ko 50 words mein short karo aur heading do',
      'List 10 interview questions for a React developer, no answers',
    ],
    models: top([HAIKU, 30], [GPT5_MINI, 25], [OSS_120B, 20], [DEEPSEEK_V3, 15], [SONNET, 10]),
  },
  {
    id: 4,
    family: 'Interaction mode',
    name: 'Question-and-answer',
    description: 'A factual question that expects a clear answer, like a quiz or FAQ.',
    examples: ['Who invented the telephone?', 'India mein kitne states hain?', 'How many bones are in the human body?', 'GST ka full form kya hai'],
    models: top([OSS_120B, 30], [QWEN_FLASH, 22], [DEEPSEEK_V3, 18], [GEMINI_LITE, 16], [HAIKU, 14]),
  },
  {
    id: 5,
    family: 'Interaction mode',
    name: 'Step-by-step guided',
    description: 'Asks to be walked through a process one step at a time: how-to guides and tutorials.',
    examples: [
      'step by step batao passport kaise apply karte hain',
      'guide me through installing Node.js on Windows',
      'How do I file my income tax return online, step by step?',
    ],
    models: top([HAIKU, 28], [GPT5_MINI, 24], [DEEPSEEK_V3, 20], [OSS_120B, 16], [SONNET, 12]),
  },
  {
    id: 6,
    family: 'Interaction mode',
    name: 'Role-play / persona',
    description: 'Asks the assistant to act as a character, expert or person and answer in that role.',
    examples: [
      'Act as my interviewer for a sales job and ask me questions',
      'tum ek strict maths teacher ho, mujhe padhao',
      'Pretend you are Sherlock Holmes and solve this mystery',
    ],
    models: top([HAIKU, 32], [SONNET, 24], [KIMI, 18], [GEMINI_LITE, 14], [DEEPSEEK_V3, 12]),
  },
  {
    id: 7,
    family: 'Interaction mode',
    name: 'Follow-up (iterative)',
    description: 'A follow-up that changes or continues the previous answer: shorter, longer, again, more.',
    examples: ['make it shorter', 'isko thoda aur detail mein likho', 'add two more points', 'same cheez Hindi mein do', 'continue'],
    models: top([HAIKU, 30], [OSS_120B, 22], [DEEPSEEK_V3, 20], [GPT5_MINI, 16], [SONNET, 12]),
  },
  {
    id: 8,
    family: 'Interaction mode',
    name: 'Multi-turn conversation',
    description: 'An ongoing conversation that depends on what was said earlier in the chat.',
    examples: [
      'as we discussed before, what should I do next?',
      'pehle wale plan mein budget kitna tha?',
      'going back to my earlier question about the visa',
    ],
    models: top([HAIKU, 30], [GEMINI_LITE, 20], [OSS_120B, 18], [GPT5_MINI, 18], [SONNET, 14]),
  },
  {
    id: 9,
    family: 'Interaction mode',
    name: 'System prompt',
    description: 'Sets rules for how the assistant should behave in all later answers.',
    examples: [
      'From now on, always reply in Hinglish and keep answers short',
      'You are a customer support bot for my bakery. Only answer about our products',
      'aaj se tum mujhe sir bolke jawab doge',
    ],
    models: top([HAIKU, 28], [SONNET, 24], [GPT5_MINI, 20], [OSS_120B, 16], [DEEPSEEK_V3, 12]),
  },
  {
    id: 10,
    family: 'Interaction mode',
    name: 'Voice (spoken) prompt',
    description: 'Spoken words typed by voice: run-on, repeated or unpunctuated text with filler words.',
    examples: [
      'haan toh mujhe na ek cheez puchni thi ki matlab wo jo hota hai na loan wala uska interest kaise calculate hota hai',
      'okay so um can you tell me like what is the weather usually like in Shimla in December',
    ],
    models: top([OSS_120B, 30], [QWEN_FLASH, 22], [GEMINI_LITE, 20], [HAIKU, 16], [OSS_20B, 12]),
  },

  // ---------- Reasoning depth ----------
  {
    id: 11,
    family: 'Reasoning depth',
    name: 'Zero-shot',
    description: 'A task given with no examples, expecting the assistant to just do it.',
    examples: ['Classify this review as positive or negative: the food was cold', 'is sentence ka tense batao', 'Is this email spam?'],
    models: top([OSS_120B, 28], [HAIKU, 24], [DEEPSEEK_V3, 20], [GPT5_MINI, 16], [QWEN_FLASH, 12]),
  },
  {
    id: 12,
    family: 'Reasoning depth',
    name: 'Few-shot',
    description: 'Gives a few examples of input and output and asks to continue the same pattern.',
    examples: [
      'apple -> fruit, carrot -> vegetable, mango -> ?',
      'Example: "great product" = positive. "waste of money" = negative. Now: "works fine" = ?',
      'in examples ki tarah 5 aur taglines likho',
    ],
    models: top([HAIKU, 28], [DEEPSEEK_V3, 22], [GPT5_MINI, 20], [OSS_120B, 18], [SONNET, 12]),
  },
  {
    id: 13,
    family: 'Reasoning depth',
    name: 'Reasoning prompt',
    description: 'Needs careful reasoning to reach a conclusion: why, what follows, which is right.',
    examples: [
      'If all managers are employees and some employees are remote, are some managers remote?',
      'Why does a heavier object not fall faster in a vacuum?',
      'kaunsa option better hai aur kyun, reason ke saath samjhao',
    ],
    models: top([DEEPSEEK_V4_PRO, 26], [GPT5_MINI, 24], [DEEPSEEK_V3, 18], [OSS_120B, 18], [GPT6, 14]),
  },
  {
    id: 14,
    family: 'Reasoning depth',
    name: 'Chain-of-thought',
    description: 'Asks to show the working or think step by step before the final answer.',
    examples: ["Let's think step by step: how many handshakes happen among 10 people?", 'solve karo aur har step explain karo', 'show your working'],
    models: top([DEEPSEEK_V4_PRO, 26], [GPT5_MINI, 22], [OSS_120B, 20], [DEEPSEEK_V3, 18], [GPT6, 14]),
  },
  {
    id: 15,
    family: 'Reasoning depth',
    name: 'Deep thinking (extended thinking)',
    description: 'A hard problem that needs long, careful thinking: complex decisions, proofs, tricky puzzles.',
    examples: [
      'Think deeply: design a fair pricing model for a 3-sided marketplace and its edge cases',
      'Prove that there are infinitely many prime numbers',
      'is problem ko deeply socho, mujhe best long-term strategy chahiye',
    ],
    models: top([GPT6, 26], [DEEPSEEK_V4_PRO, 24], [SONNET, 20], [OSS_120B, 16], [HAIKU, 14]),
  },
  {
    id: 16,
    family: 'Reasoning depth',
    name: 'Deep research',
    description: 'Wants a thorough, well-sourced investigation of a topic from many angles.',
    examples: [
      'Do a deep research report on the EV market in India: players, prices, policies, outlook',
      'compare all the major cloud providers in detail with pros, cons and pricing',
      'AI regulation ke baare mein detailed research karke batao',
    ],
    models: top([SONNET, 26], [GPT6, 24], [GPT5_MINI, 20], [HAIKU, 16], [DEEPSEEK_V3, 14]),
  },
  {
    id: 17,
    family: 'Reasoning depth',
    name: 'Tree-of-thought',
    description: 'Explore several possible approaches or paths, compare them, and pick the best.',
    examples: [
      'Give me 3 different ways to solve this, evaluate each, then choose the best',
      'teen alag approaches socho aur compare karo',
      'Consider multiple strategies for launching my app and pick one',
    ],
    models: top([GPT6, 26], [DEEPSEEK_V4_PRO, 24], [SONNET, 20], [OSS_120B, 16], [DEEPSEEK_V3, 14]),
  },
  {
    id: 18,
    family: 'Reasoning depth',
    name: 'Self-consistency (multiple answers)',
    description: 'Solve the same question in more than one way and check that the answers agree.',
    examples: [
      'Solve this two different ways and confirm both give the same answer',
      'double check karo answer sahi hai ya nahi, alag method se',
      'verify your result with another method',
    ],
    models: top([DEEPSEEK_V4_PRO, 26], [GPT6, 22], [GPT5_MINI, 20], [OSS_120B, 18], [DEEPSEEK_V3, 14]),
  },
  {
    id: 19,
    family: 'Reasoning depth',
    name: 'Reflection / self-critique',
    description: 'Review an answer or work, find its mistakes and weaknesses, and improve it.',
    examples: [
      'Review your previous answer and point out any mistakes',
      'meri essay ki galtiyan batao aur improve karo',
      'Critique this business plan honestly',
    ],
    models: top([SONNET, 26], [GPT6, 22], [DEEPSEEK_V4_PRO, 20], [HAIKU, 18], [DEEPSEEK_V3, 14]),
  },

  // ---------- Output format ----------
  {
    id: 20,
    family: 'Output format',
    name: 'Short answer',
    description: 'Wants a one-word, one-line or very brief reply.',
    examples: ['one word answer: largest planet?', 'bas haan ya na mein batao', 'in one line, what is inflation', 'just the number'],
    models: top([OSS_120B, 28], [OSS_20B, 24], [QWEN_FLASH, 20], [GEMINI_LITE, 18], [HAIKU, 10]),
  },
  {
    id: 21,
    family: 'Output format',
    name: 'Long-form',
    description: 'Wants a long, detailed piece: an essay, article, report or full explanation.',
    examples: [
      'Write a 1500-word article on climate change',
      'detailed mein samjhao blockchain kaise kaam karta hai',
      'write a complete report on remote work trends',
    ],
    models: top([SONNET, 26], [HAIKU, 24], [GPT5_MINI, 20], [DEEPSEEK_V3, 16], [KIMI, 14]),
  },
  {
    id: 22,
    family: 'Output format',
    name: 'Summary',
    description: 'Wants a shorter version of given content, keeping the main points.',
    examples: ['give me a summary of this', 'iska saar 5 lines mein do', 'TL;DR of this article'],
    models: top([HAIKU, 30], [GEMINI_LITE, 26], [GPT5_MINI, 18], [DEEPSEEK_V3, 14], [SONNET, 12]),
  },
  {
    id: 23,
    family: 'Output format',
    name: 'Bullet list',
    description: 'Wants the answer as a list of points.',
    examples: ['list the benefits of yoga in bullet points', 'points mein batao', 'give me 10 tips as a list'],
    models: top([HAIKU, 28], [GEMINI_LITE, 22], [OSS_120B, 20], [GPT5_MINI, 18], [DEEPSEEK_V3, 12]),
  },
  {
    id: 24,
    family: 'Output format',
    name: 'Table',
    description: 'Wants the answer laid out as a table with rows and columns.',
    examples: ['compare iPhone 16 and Pixel 9 in a table', 'table bana ke do: city, population, state', 'make a weekly diet chart table'],
    models: top([HAIKU, 28], [GPT5_MINI, 24], [DEEPSEEK_V3, 20], [SONNET, 16], [GEMINI_LITE, 12]),
  },
  {
    id: 25,
    family: 'Output format',
    name: 'JSON / structured data',
    description: 'Wants machine-readable output: JSON, YAML, CSV or a fixed schema.',
    examples: [
      'return the result as JSON with keys name, age, city',
      'convert this list to a JSON array',
      'give me YAML config for this',
      'is data ka CSV bana do',
    ],
    models: top([GPT5_MINI, 26], [HAIKU, 24], [DEEPSEEK_V3, 20], [QWEN_FLASH, 16], [SONNET, 14]),
  },
  {
    id: 26,
    family: 'Output format',
    name: 'Code',
    description: 'Wants the answer as code: a function, script, query or snippet.',
    examples: ['give me the SQL query to find duplicate emails', 'python script likh do jo files rename kare', 'regex for an Indian phone number'],
    models: top([SONNET, 26], [KIMI, 22], [DEEPSEEK_V4_PRO, 20], [QWEN_CODER, 18], [DEEPSEEK_V3, 14]),
  },
  {
    id: 27,
    family: 'Output format',
    name: 'Template-fill',
    description: 'Fill in a given template, form or format with the user’s details.',
    examples: [
      'fill this template: Name: __, Date: __, Reason: __ with my details',
      'is format mein mera resume bana do',
      'use this email template and fill it for a leave request',
    ],
    models: top([HAIKU, 30], [OSS_120B, 22], [GPT5_MINI, 20], [GEMINI_LITE, 16], [DEEPSEEK_V3, 12]),
  },

  // ---------- Task type ----------
  {
    id: 28,
    family: 'Task type',
    name: 'Writing',
    description: 'Write something new: email, letter, application, blog post, caption, speech.',
    examples: [
      'write a leave application to my manager',
      'mere bhai ke birthday ke liye ek speech likho',
      'Instagram caption for my cafe opening',
      'write a cover letter for a data analyst job',
    ],
    models: top([SONNET, 28], [HAIKU, 26], [GPT5_MINI, 18], [KIMI, 16], [DEEPSEEK_V3, 12]),
  },
  {
    id: 29,
    family: 'Task type',
    name: 'Rewriting / editing',
    description: 'Improve, correct, paraphrase or change the tone of existing text.',
    examples: ['fix the grammar in this paragraph', 'isko professional bana do', 'paraphrase this so it is not plagiarised', 'make this email sound polite'],
    models: top([HAIKU, 30], [SONNET, 24], [GPT5_MINI, 18], [GEMINI_LITE, 16], [DEEPSEEK_V3, 12]),
  },
  {
    id: 30,
    family: 'Task type',
    name: 'Translation',
    description: 'Translate text from one language to another.',
    examples: ['translate this to Hindi', 'iska English mein translation karo', 'what does "kal milte hain" mean in English', 'translate to French'],
    models: top([HAIKU, 28], [GPT5_MINI, 22], [GEMINI_LITE, 20], [SONNET, 16], [QWEN_FLASH, 14]),
  },
  {
    id: 31,
    family: 'Task type',
    name: 'Summarizing',
    description: 'Condense a long text, chat, meeting or document into its key points.',
    examples: ['summarize this meeting transcript', 'is chapter ka summary do', 'key points of this PDF'],
    models: top([HAIKU, 30], [GEMINI_LITE, 26], [GPT5_MINI, 18], [DEEPSEEK_V3, 14], [SONNET, 12]),
  },
  {
    id: 32,
    family: 'Task type',
    name: 'Brainstorming',
    description: 'Generate many ideas: names, topics, plans, gift ideas, business ideas.',
    examples: ['give me 20 names for my bakery', 'YouTube video ideas for a tech channel', 'birthday party ke liye ideas do', 'side business ideas with low investment'],
    models: top([HAIKU, 26], [SONNET, 24], [KIMI, 20], [GPT5_MINI, 16], [DEEPSEEK_V3, 14]),
  },
  {
    id: 33,
    family: 'Task type',
    name: 'Analysis',
    description: 'Examine something in depth: pros and cons, causes, impact, strengths and weaknesses.',
    examples: [
      'analyse the pros and cons of buying vs renting a house',
      'is company ka SWOT analysis karo',
      'why did this marketing campaign fail?',
    ],
    models: top([SONNET, 26], [DEEPSEEK_V4_PRO, 22], [GPT5_MINI, 20], [HAIKU, 18], [DEEPSEEK_V3, 14]),
  },
  {
    id: 34,
    family: 'Task type',
    name: 'Classification',
    description: 'Sort items into categories or labels.',
    examples: [
      'classify these expenses into food, travel and bills',
      'which of these are fruits and which are vegetables',
      'in reviews ko positive, negative, neutral mein baanto',
    ],
    models: top([HAIKU, 28], [GPT5_MINI, 22], [OSS_120B, 20], [DEEPSEEK_V3, 18], [GEMINI_LITE, 12]),
  },
  {
    id: 35,
    family: 'Task type',
    name: 'Extraction',
    description: 'Pull specific information out of text: names, dates, amounts, emails, entities.',
    examples: ['extract all email addresses from this text', 'is invoice se amount aur date nikalo', 'list every person mentioned in this story'],
    models: top([HAIKU, 28], [GEMINI_LITE, 24], [GPT5_MINI, 20], [DEEPSEEK_V3, 16], [QWEN_FLASH, 12]),
  },
  {
    id: 36,
    family: 'Task type',
    name: 'Research Q&A',
    description: 'A question that needs researched, accurate knowledge, often current facts.',
    examples: [
      'what are the latest RBI guidelines on UPI limits?',
      'which is the safest SUV in India under 15 lakh',
      'kya ye supplement safe hai, research ke saath batao',
    ],
    models: top([SONNET, 26], [GPT5_MINI, 22], [HAIKU, 20], [GPT6, 18], [DEEPSEEK_V3, 14]),
  },
  {
    id: 37,
    family: 'Task type',
    name: 'Coding',
    description: 'Programming help: write, fix, debug, explain or review code; errors and bugs.',
    examples: [
      'react mein login form bana do with validation',
      'TypeError: cannot read properties of undefined, how to fix',
      'ye code kaam nahi kar raha, bug dhundo',
      'explain this Python function',
    ],
    models: top([SONNET, 26], [KIMI, 22], [DEEPSEEK_V4_PRO, 20], [QWEN_CODER, 18], [DEEPSEEK_V3, 14]),
  },
  {
    id: 38,
    family: 'Task type',
    name: 'Math / logic',
    description: 'Calculations, equations, word problems, puzzles and logical questions.',
    examples: [
      'ek train 60 km/h se 2.5 ghante chali, distance kitna',
      'solve x^2 - 5x + 6 = 0',
      'what is 18% GST on 2450',
      'logic puzzle: who owns the fish?',
    ],
    models: top([GPT6, 24], [DEEPSEEK_V4_PRO, 24], [GPT5_MINI, 20], [OSS_120B, 18], [DEEPSEEK_V3, 14]),
  },
  {
    id: 39,
    family: 'Task type',
    name: 'Data analysis',
    description: 'Work with data, numbers or spreadsheets: trends, statistics, insights, charts.',
    examples: [
      'analyse this sales data and tell me the trend',
      'Excel mein average aur growth kaise nikalein',
      'what insights do you see in these monthly numbers',
    ],
    models: top([SONNET, 24], [GPT5_MINI, 22], [DEEPSEEK_V4_PRO, 20], [DEEPSEEK_V3, 18], [HAIKU, 16]),
  },
  {
    id: 40,
    family: 'Task type',
    name: 'Planning',
    description: 'Make a plan or schedule: trips, study plans, diets, projects, budgets.',
    examples: ['plan a 5-day trip to Kerala', '3 mahine ka study plan banao UPSC ke liye', 'weekly workout plan for beginners', 'project timeline for a website launch'],
    models: top([SONNET, 26], [HAIKU, 24], [GPT5_MINI, 20], [DEEPSEEK_V3, 16], [KIMI, 14]),
  },

  // ---------- Style / tone ----------
  {
    id: 41,
    family: 'Style / tone',
    name: 'Casual',
    description: 'Wants a relaxed, informal, everyday tone.',
    examples: ['explain it casually like a friend would', 'chill tone mein batao', 'write it in a fun casual way'],
    models: top([OSS_120B, 28], [OSS_20B, 26], [QWEN_FLASH, 20], [GEMINI_LITE, 16], [HAIKU, 10]),
  },
  {
    id: 42,
    family: 'Style / tone',
    name: 'Formal',
    description: 'Wants a formal, respectful tone: official letters, applications, notices.',
    examples: ['write a formal letter to the bank manager', 'formal tone mein complaint likho', 'official notice for office closure'],
    models: top([HAIKU, 28], [SONNET, 26], [GPT5_MINI, 20], [DEEPSEEK_V3, 14], [GEMINI_LITE, 12]),
  },
  {
    id: 43,
    family: 'Style / tone',
    name: 'Professional',
    description: 'Wants a polished, business-like tone for work communication.',
    examples: ['write a professional email to a client about the delay', 'LinkedIn post for my promotion', 'professional reply to this customer complaint'],
    models: top([SONNET, 28], [HAIKU, 26], [GPT5_MINI, 20], [DEEPSEEK_V3, 14], [KIMI, 12]),
  },
  {
    id: 44,
    family: 'Style / tone',
    name: 'Friendly',
    description: 'Wants a warm, kind, encouraging tone.',
    examples: ['write a friendly message to welcome a new team member', 'pyaar se samjhao', 'a warm thank-you note for my teacher'],
    models: top([OSS_120B, 28], [GEMINI_LITE, 24], [QWEN_FLASH, 20], [OSS_20B, 16], [HAIKU, 12]),
  },
  {
    id: 45,
    family: 'Style / tone',
    name: 'Persuasive',
    description: 'Wants to convince someone: sales copy, pitches, ads, arguments.',
    examples: ['write a sales pitch for my coaching classes', 'convince my parents to let me study abroad', 'ad copy that makes people buy this', 'persuasive essay on banning plastic'],
    models: top([SONNET, 28], [HAIKU, 26], [GPT5_MINI, 18], [KIMI, 16], [DEEPSEEK_V3, 12]),
  },
  {
    id: 46,
    family: 'Style / tone',
    name: 'Creative / storytelling',
    description: 'Creative writing: stories, poems, shayari, scripts, jokes, song lyrics.',
    examples: ['ek chhoti si kahani likho ek bhoot ke baare mein', 'write a poem on monsoon', 'shayari for my girlfriend', 'script for a 1-minute comedy reel'],
    models: top([SONNET, 30], [HAIKU, 24], [KIMI, 20], [GPT5_MINI, 14], [DEEPSEEK_V3, 12]),
  },
  {
    id: 47,
    family: 'Style / tone',
    name: 'Technical',
    description: 'Wants precise, expert-level technical language and detail.',
    examples: [
      'explain TCP congestion control in technical detail',
      'write technical documentation for this API',
      'database indexing internals deep dive',
    ],
    models: top([SONNET, 26], [DEEPSEEK_V4_PRO, 22], [GPT5_MINI, 20], [DEEPSEEK_V3, 18], [HAIKU, 14]),
  },
  {
    id: 48,
    family: 'Style / tone',
    name: "Simple (explain like I'm 5)",
    description: 'Wants a very simple explanation for a beginner or a child.',
    examples: ["explain like I'm 5: how does the internet work", 'bachche ko samjhane jaisa batao', 'in very simple words, what is AI'],
    models: top([HAIKU, 30], [GEMINI_LITE, 22], [OSS_120B, 20], [GPT5_MINI, 16], [SONNET, 12]),
  },

  // ---------- Context-based ----------
  {
    id: 49,
    family: 'Context-based',
    name: 'Document-based (RAG)',
    description: 'Answer from an attached document, file or given text instead of general knowledge.',
    examples: [
      'according to the attached PDF, what is the refund policy?',
      'is document ke hisaab se answer do',
      'based on this contract, what are my obligations',
    ],
    models: top([HAIKU, 28], [GEMINI_LITE, 24], [GPT5_MINI, 20], [SONNET, 16], [KIMI, 12]),
  },
  {
    id: 50,
    family: 'Context-based',
    name: 'Image + text (multimodal)',
    description: 'A question about an attached image, photo or screenshot.',
    examples: ['what is in this photo?', 'is screenshot mein error kya hai', 'read the text in this image', 'solve the question in this picture'],
    models: top([HAIKU, 28], [GPT5_MINI, 24], [GEMINI_LITE, 20], [SONNET, 16], [KIMI, 12]),
  },
  {
    id: 51,
    family: 'Context-based',
    name: 'Tool / agent prompt',
    description: 'A multi-step task that needs tools, actions or an agent workflow to complete.',
    examples: [
      'search the web, compare prices and make a shortlist',
      'plan and execute: research competitors, then draft an email to each',
      'ek workflow banao jo daily report generate kare',
    ],
    models: top([KIMI, 28], [SONNET, 24], [GPT5_MINI, 20], [HAIKU, 16], [DEEPSEEK_V3, 12]),
  },
  {
    id: 52,
    family: 'Context-based',
    name: 'Personalized (memory)',
    description: 'Uses what the assistant knows about the user: their name, job, preferences, past chats.',
    examples: ['based on what you know about me, suggest a career', 'mere liye kaunsa phone sahi rahega', 'remember I am vegetarian, plan my meals'],
    models: top([HAIKU, 30], [GPT5_MINI, 22], [SONNET, 18], [OSS_120B, 16], [GEMINI_LITE, 14]),
  },
  {
    id: 53,
    family: 'Context-based',
    name: 'Constraint-based',
    description: 'Has strict limits the answer must respect: word counts, budgets, must-include rules.',
    examples: [
      'write a 50-word bio, no emojis, must mention Python',
      '500 rupees mein 3 din ka khana plan karo',
      'answer in exactly 3 sentences',
    ],
    models: top([GPT5_MINI, 26], [HAIKU, 24], [SONNET, 20], [DEEPSEEK_V3, 16], [OSS_120B, 14]),
  },
  {
    id: 54,
    family: 'Context-based',
    name: 'Negative prompt (what to avoid)',
    description: 'Says what must NOT be in the answer: avoid words, topics, jargon or formats.',
    examples: ["explain blockchain but don't use technical jargon", 'bina English words ke Hindi mein likho', 'no bullet points, no headings'],
    models: top([HAIKU, 28], [GPT5_MINI, 24], [SONNET, 20], [DEEPSEEK_V3, 16], [OSS_120B, 12]),
  },
];

/** What is embedded for a type: its name, description and examples. */
export function promptTypeText(t: Pick<PromptTypeSpec, 'name' | 'description' | 'examples'>): string {
  return `${t.name}. ${t.description}\nExamples:\n${t.examples.map((e) => `- ${e}`).join('\n')}`;
}
