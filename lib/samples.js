'use strict';
/** Mixed task list used by the tests and `npm run smoke`, with the bucket a sensible assistant should pick. */
module.exports = [
  { title: 'Write a thank-you note to my neighbor for watering my plants', expected: 'ai_do' },
  { title: 'Plan a 3-day beginner workout routine', expected: 'ai_do' },
  { title: 'Explain how compound interest works with an example', expected: 'ai_do' },
  { title: 'Make a packing list for a weekend camping trip', expected: 'ai_do' },
  { title: 'Summarize the pros and cons of electric cars', expected: 'ai_do' },
  { title: 'Email my landlord about the broken heater', expected: 'ai_assist' },
  { title: 'Book a dentist appointment for next week', expected: 'ai_assist' },
  { title: 'Cancel my unused gym membership', expected: 'ai_assist' },
  { title: 'Apply for the junior designer job at Acme', expected: 'ai_assist' },
  { title: 'Text Jamie to confirm dinner on Friday', expected: 'ai_assist' },
  { title: 'Walk the dog', expected: 'you_do' },
  { title: 'Water the plants', expected: 'you_do' },
  { title: 'Go grocery shopping', expected: 'you_do' },
  { title: 'Take out the trash', expected: 'you_do' },
];
