// Berean Standard Bible (public domain). Used by the cross button easter egg.
export interface Verse {
  ref: string
  text: string
}

export const VERSES: readonly Verse[] = [
  { ref: 'John 3:16', text: 'For God so loved the world that He gave His one and only Son, that everyone who believes in Him shall not perish but have eternal life.' },
  { ref: 'Romans 5:8', text: 'But God proves His love for us in this: While we were still sinners, Christ died for us.' },
  { ref: '1 John 4:19', text: 'We love because He first loved us.' },
  { ref: 'Isaiah 43:1', text: 'Now this is what the LORD says, He who created you, O Jacob, and He who formed you, O Israel: “Do not fear, for I have redeemed you; I have called you by your name; you are Mine!”' },
  { ref: 'Jeremiah 31:3', text: 'The LORD appeared to us in the past, saying: “I have loved you with an everlasting love; therefore I have drawn you with loving devotion.”' },
  { ref: 'Matthew 11:28', text: 'Come to Me, all you who are weary and burdened, and I will give you rest.' },
  { ref: 'John 6:37', text: 'Everyone the Father gives Me will come to Me, and the one who comes to Me I will never drive away.' },
  { ref: 'Revelation 3:20', text: 'Behold, I stand at the door and knock. If anyone hears My voice and opens the door, I will come in and dine with him, and he with Me.' },
  { ref: 'John 10:10', text: 'The thief comes only to steal and kill and destroy. I have come that they may have life, and have it in all its fullness.' },
  { ref: 'Luke 19:10', text: 'For the Son of Man came to seek and to save the lost.' },
  { ref: 'Luke 5:32', text: 'I have not come to call the righteous, but sinners, to repentance.' },
  { ref: 'Isaiah 1:18', text: '“Come now, let us reason together,” says the LORD. “Though your sins are like scarlet, they will be as white as snow; though they are as red as crimson, they will become like wool.”' },
  { ref: 'Ezekiel 33:11', text: 'Say to them: ‘As surely as I live, declares the Lord GOD, I take no pleasure in the death of the wicked, but rather that the wicked should turn from their ways and live. Turn! Turn from your evil ways! For why should you die, O house of Israel?’' },
  { ref: 'John 8:12', text: 'Once again, Jesus spoke to the people and said, “I am the light of the world. Whoever follows Me will never walk in the darkness, but will have the light of life.”' },
  { ref: 'John 11:25', text: 'Jesus said to her, “I am the resurrection and the life. Whoever believes in Me will live, even though he dies.”' },
  { ref: 'John 14:6', text: 'Jesus answered, “I am the way and the truth and the life. No one comes to the Father except through Me.”' },
  { ref: '1 Timothy 2:4', text: 'who wants everyone to be saved and to come to the knowledge of the truth.' },
  { ref: 'John 6:35', text: 'Jesus answered, “I am the bread of life. Whoever comes to Me will never hunger, and whoever believes in Me will never thirst.”' },
  { ref: 'John 6:51', text: 'I am the living bread that came down from heaven. If anyone eats of this bread, he will live forever. And this bread, which I will give for the life of the world, is My flesh.' },
  { ref: 'Psalm 34:8', text: 'Taste and see that the LORD is good; blessed is the man who takes refuge in Him!' },
]

/** Random verse; `rand` is injectable for tests. Avoids repeating `lastRef`. */
export function pickVerse(rand: () => number = Math.random, lastRef?: string): Verse {
  const pool = VERSES.filter(v => v.ref !== lastRef)
  return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))]
}

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']

export function numberWords(n: number): string {
  if (n < 20) return ONES[n]
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '')
  return ONES[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' + numberWords(n % 100) : '')
}

/** "1 John 4:19" becomes "First John, chapter four, verse nineteen"; psalms drop "chapter". */
export function spokenReference(ref: string): string {
  const book = ref.match(/^([123]) /)
  const ordinal = book ? ['', 'First', 'Second', 'Third'][Number(book[1])] + ' ' : ''
  const rest = book ? ref.slice(2) : ref
  return ordinal + rest.replace(/^(\D+?) (\d+):(\d+)$/, (_, name: string, c: string, v: string) =>
    `${name}${name === 'Psalm' ? ' ' : ', chapter '}${numberWords(Number(c))}, verse ${numberWords(Number(v))}`)
}

/** The verse first, then its reference, the way it is quoted aloud. */
export function verseSpeech(v: Verse): string {
  return `${v.text} ${spokenReference(v.ref)}.`
}
