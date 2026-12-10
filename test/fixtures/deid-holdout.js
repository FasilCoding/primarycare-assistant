// Held-out synthetic cases: written separately from the rules and NOT tuned against.
// Used to report an honest catch rate (some misses are expected; see eval output).
export const HOLDOUT = [
  { text: 'Kevin, my coworker, coughed on me all week.', remove: ['Kevin'], keep: ['coworker', 'coughed', 'all week'] },
  { text: 'Fever started the 5th of March.', remove: ['5th of March'], keep: ['Fever'] },
  { text: 'I drive for Uber and sit 10 hours a day.', remove: ['Uber'], keep: ['sit 10 hours a day'] },
  { text: 'Our neighbor Mrs. Alvarez found me on the floor.', remove: ['Alvarez'], keep: ['neighbor', 'found me on the floor'] },
  { text: 'I was at St. Luke\'s ER on Feb 20 for the same thing.', remove: ['Luke', 'Feb 20'], keep: ['same thing'] },
  { text: 'Grandma is 97 and lives with us, she had the flu too.', remove: ['97'], keep: ['flu'] },
  { text: 'Text me at (773) 555-0199.', remove: ['555-0199'], keep: [] },
  { text: 'I just got back from a cruise to Cozumel.', remove: ['Cozumel'], keep: ['cruise'] },
  { text: 'My son Ethan, 6, has the same sore throat.', remove: ['Ethan'], keep: ['son', '6', 'sore throat'] },
  { text: 'Hurt my knee playing for the Riverside Rangers on Saturday morning.', remove: ['Riverside Rangers', 'Saturday'], keep: ['Hurt my knee', 'morning'] },
  { text: 'I work the register at Kroger on Main.', remove: ['Kroger'], keep: ['register'] },
  { text: 'Last seen by Dr Nguyen in January 2026.', remove: ['Nguyen', 'January 2026'], keep: [] },
  { text: 'I am a teacher at Roosevelt Middle and three students have pink eye.', remove: ['Roosevelt'], keep: ['teacher', 'pink eye'] },
  { text: 'On 03/02/26 I noticed blood in my stool.', remove: ['03/02/26'], keep: ['blood in my stool'] },
  { text: 'Anna and I both ate the chicken at the party.', remove: ['Anna'], keep: ['ate the chicken', 'party'] },
  { text: 'I live in Evanston and the pollen is terrible.', remove: ['Evanston'], keep: ['pollen'] },
  { text: 'Policy # XG4471923 with BlueCross.', remove: ['XG4471923'], keep: [] },
  { text: 'Since New Year\'s I have lost 10 pounds without trying.', remove: ['New Year'], keep: ['lost 10 pounds'] },
  { text: 'My father, 89, has the same cough.', remove: [], keep: ['89', 'father', 'same cough'] },
  { text: 'Started feeling dizzy around Thanksgiving.', remove: ['Thanksgiving'], keep: ['dizzy'] },
];

// Ordinary clinical answers: should pass through essentially unchanged (over-redaction check).
export const CLEAN = [
  'Sore throat and fever for three days, worse when swallowing.',
  'Sharp pain in the lower right side of my belly since yesterday.',
  'Moderate (4-6)',
  'I tried Tylenol and rest but it did not help.',
  'Headache every morning for two weeks, sometimes with nausea.',
  'Comes and goes',
  'My ankle is swollen after I twisted it running.',
  'I have diabetes and my sugar has been high this week.',
  'Coughing up green mucus, no shortness of breath.',
  'Rash on both arms that itches more at night.',
  'Pain is 7/10 and gets worse when I bend over.',
  'I may need a refill of my inhaler; I use it twice a day.',
];
