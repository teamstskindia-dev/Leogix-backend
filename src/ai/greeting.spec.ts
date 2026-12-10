import { isGreeting, nameMemories } from './greeting.js';

describe('isGreeting', () => {
  it.each([
    'hi', 'hii', 'Hiiii!', 'hie', 'hy', 'hey', 'heyy 👋', 'hello', 'Hellooo!!', 'helo', 'hlo', 'yo', 'sup', 'wassup', "what's up?",
    'hi there', 'hello leo', 'hey bro', 'hi again', 'good morning 😊', 'Good night ji', 'gm', 'how are you?', 'how r u', 'hi, how are you doing?',
    'kese ho', 'kaise ho', 'Kaise ho bhai?', 'aap kaise ho', 'kaise hain aap', 'hi leo kese ho', 'hello bhai kaise ho?', 'aur kaise ho',
    'kya haal hai', 'kya hal chal', 'kya chal raha hai', 'namaste ji', 'Namaskar 🙏', 'ram ram bhai',
    'thanks', 'thank you so much', 'thanku', 'shukriya', 'dhanyavaad', 'bye', 'good bye', 'see you',
    'नमस्ते', 'कैसे हो', 'धन्यवाद',
  ])('"%s" is a greeting', (text) => {
    expect(isGreeting(text)).toBe(true);
  });

  it.each([
    '', '   ', '👋', 'bhai', 'leo',
    'hi, write a poem about rain', 'hello can you help me with python', 'hi I am Amit', 'hi this side Amit', 'hey make an image of a cat',
    'kaise ho sakta hai ye', 'how are you different from ChatGPT?', 'how are you built', 'good morning message for my wife',
    'thanks, now make it shorter', 'ok', 'yes', 'haan', 'cool', 'who are you', 'what can you do',
    'hi '.repeat(40),
  ])('"%s" is not a greeting', (text) => {
    expect(isGreeting(text)).toBe(false);
  });
});

describe('nameMemories', () => {
  it('keeps only what to call the user', () => {
    const memories = [
      { content: "User's name is Prem." },
      { content: "Wants to be called 'buddy'." },
      { content: 'Is a software engineer with 3 years of experience.' },
      { content: 'Prefers short answers.' },
    ];
    expect(nameMemories(memories).map((m) => m.content)).toEqual(["User's name is Prem.", "Wants to be called 'buddy'."]);
  });
});
