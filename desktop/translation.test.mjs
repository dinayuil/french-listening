import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTranslation, translationParagraphs } from './translation.mjs';

const demoCues = [
  {
    start: 0,
    end: 6.682,
    text: 'Le samedi matin, Camille entraîne son frère dans une petite librairie de quartier.',
  },
  {
    start: 6.682,
    end: 19.465,
    text: 'Sur une table, des livres d’occasion attendent de nouveaux lecteurs. Certains ont des pages cornées. D’autres portent encore le nom de leur ancien propriétaire.',
  },
  {
    start: 19.465,
    end: 29.827,
    text: 'Camille choisit un roman à trois euros. Entre deux pages, elle trouve un ticket de métro datant de 1998.',
  },
  {
    start: 29.827,
    end: 36.817,
    text: 'La libraire lui explique que les lecteurs rapportent souvent leurs livres après les avoir terminés.',
  },
  {
    start: 36.817,
    end: 44.388,
    text: 'Avant de partir, Camille propose de revenir avec les romans qu’elle garde chez elle depuis des années.',
  },
  {
    start: 44.388,
    end: 52.579,
    text: 'Son frère sourit. Lui aussi a trouvé un livre, mais il compte le garder un peu plus longtemps.',
  },
];

test('groups continuous cue sentences into a semantic block', () => {
  const blocks = translationParagraphs({ cues: demoCues });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].start, 0);
  assert.equal(blocks[0].end, 52.579);
  assert.match(blocks[0].text, /Le samedi matin/);
  assert.match(blocks[0].text, /un peu plus longtemps/);
});

test('keeps untimed paragraphs separate with null times', () => {
  const blocks = translationParagraphs({ paragraphs: ['Bonjour.', 'Comment ça va ?'] });
  assert.deepEqual(blocks, [
    { start: null, end: null, text: 'Bonjour.' },
    { start: null, end: null, text: 'Comment ça va ?' },
  ]);
});

test('starts a new block at a speaker turn', () => {
  const blocks = translationParagraphs({
    cues: [
      { start: 0, end: 2, text: '— Tu viens ?' },
      { start: 2, end: 4, text: '— Oui, j’arrive.' },
      { start: 4, end: 6, text: '— Parfait.' },
    ],
  });
  assert.deepEqual(blocks.map(block => block.text), ['— Tu viens ?', '— Oui, j’arrive.', '— Parfait.']);
});

test('starts a new block after a clear pause', () => {
  const blocks = translationParagraphs({
    cues: [
      { start: 0, end: 2, text: 'Bonjour.' },
      { start: 5, end: 7, text: 'Comment ça va ?' },
    ],
  });
  assert.equal(blocks.length, 2);
});

test('keeps the maximum covered end for overlapping cues and unfinished buffering', () => {
  const blocks = translationParagraphs({
    cues: [
      { start: 0, end: 10, text: 'Il a commencé une phrase' },
      { start: 5, end: 6, text: 'qui finit ici.' },
      { start: 7, end: 8, text: 'Puis une autre phrase.' },
    ],
  });
  assert.equal(blocks.length, 1);
  assert.deepEqual([blocks[0].start, blocks[0].end], [0, 10]);
});

test('flushes a punctuation-light sentence at a large silence', () => {
  const blocks = translationParagraphs({
    cues: [
      { start: 0, end: 2, text: 'Une phrase sans point' },
      { start: 8, end: 10, text: 'Une autre phrase sans point' },
    ],
  });
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks.map(block => [block.start, block.end]), [[0, 2], [8, 10]]);
});

test('groups three continuous cues into one [0,7] block', () => {
  const blocks = translationParagraphs({
    cues: [
      {
        start: 0,
        end: 2.5,
        text: 'Pour préparer une salade pour le dîner, Paul est passé au marché.',
      },
      { start: 2.5, end: 4.5, text: 'Il a pris un avocat.' },
      { start: 4.5, end: 7, text: 'Il a cherché ensuite des tomates et du citron.' },
    ],
  });
  assert.equal(blocks.length, 1);
  assert.deepEqual([blocks[0].start, blocks[0].end], [0, 7]);
});

test('splits an oversized paragraph only between sentences', () => {
  const sentence = 'Ceci est une phrase complète.';
  const text = Array.from({ length: 120 }, () => sentence).join(' ');
  const blocks = translationParagraphs({ paragraphs: [text] });
  assert.ok(blocks.length > 1);
  assert.ok(blocks.every(block => block.text.length <= 3_000));
  assert.ok(blocks.every(block => block.start === null && block.end === null));
  assert.ok(blocks.every(block => block.text.endsWith('.')));
});

test('rejects invalid timestamps and auto-splits an oversized single sentence', () => {
  assert.throws(
    () => translationParagraphs({ cues: [{ start: 0, end: Number.NaN, text: 'Bonjour.' }] }),
    error => error.code === 'invalid_input',
  );

  const text = `${'a'.repeat(3_100)}.`;
  const blocks = translationParagraphs({ paragraphs: [text] });
  assert.ok(blocks.length > 1);
  assert.ok(blocks.every(block => block.start === null && block.end === null));
  assert.ok(blocks.every(block => block.text.length <= 3_000));
  assert.equal(blocks.map(block => block.text).join(''), text);
});

function frenchWords(count, offset = 0) {
  const words = [
    'le', 'petit', 'garçon', 'regarde', 'la', 'mer', 'et', 'les', 'vagues',
    'qui', 'montent', 'doucement', 'sur', 'le', 'sable', 'chaud', 'du',
    'matin', 'calme', 'puis', 'il', 'court', 'vers', 'les', 'rochers',
    'brillants', 'sous', 'le', 'soleil', 'pâle', 'de', 'cette', 'belle',
    'journée', 'avec', 'beaucoup', 'de', 'joie',
  ];
  return Array.from({ length: count }, (_, index) => words[(offset + index) % words.length]).join(' ');
}

test('splits an overlong unpunctuated one-speaker cue run at cue boundaries', () => {
  const cues = Array.from({ length: 36 }, (_, index) => ({
    start: index * 5,
    end: (index + 1) * 5,
    text: frenchWords(40, index * 3),
  }));
  const source = cues.map(cue => cue.text).join(' ');
  assert.ok(source.length > 7_000);

  const blocks = translationParagraphs({ cues });
  assert.ok(blocks.length > 1);
  assert.ok(blocks.every(block => block.text.length <= 3_000));
  assert.equal(blocks.map(block => block.text).join(' '), source);
  assert.equal(blocks[0].start, 0);
  assert.equal(blocks.at(-1).end, cues.at(-1).end);

  const starts = new Set(cues.map(cue => cue.start));
  const ends = new Set(cues.map(cue => cue.end));
  for (const [index, block] of blocks.entries()) {
    assert.ok(starts.has(block.start), `block ${index} start ${block.start} must be a cue start`);
    assert.ok(ends.has(block.end), `block ${index} end ${block.end} must be a cue end`);
    assert.ok(block.start < block.end);
    if (index > 0) assert.equal(block.start, blocks[index - 1].end);
  }
});

test('splits one oversized cue and reuses its exact times for every piece', () => {
  const text = Array.from({ length: 700 }, (_, index) => `mot${index % 37}`).join(' ');
  assert.ok(text.length > 3_000);

  const blocks = translationParagraphs({ cues: [{ start: 42, end: 48, text }] });
  assert.ok(blocks.length > 1);
  assert.ok(blocks.every(block => block.start === 42 && block.end === 48));
  assert.ok(blocks.every(block => block.text.length <= 3_000));
  assert.equal(blocks.map(block => block.text).join(' '), text);
});

test('splits an untimed overlong unbroken token without invalid characters', () => {
  const text = 'a'.repeat(7_000);
  const blocks = translationParagraphs({ paragraphs: [text] });
  assert.ok(blocks.length > 1);
  assert.ok(blocks.every(block => block.start === null && block.end === null));
  assert.ok(blocks.every(block => block.text.length <= 3_000));
  assert.equal(blocks.map(block => block.text).join(''), text);

  const emoji = '😀'.repeat(3_000);
  const pieces = translationParagraphs({ paragraphs: [emoji] });
  assert.ok(pieces.length > 1);
  assert.equal(pieces.map(block => block.text).join(''), emoji);
  assert.ok(pieces.every(block => !block.text
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/gu, '')
    .match(/[\uD800-\uDFFF]/u)));
});

test('lists both pinned models and handles empty input without a model', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ecoute-translation-test-'));
  try {
    const translation = createTranslation({ dataDir: directory, resourceDir: directory });
    const models = await translation.listModels();
    assert.deepEqual(models.map(model => model.id), ['hymt-7b', 'hymt-1.8b']);
    assert.ok(models.every(model => model.installed === false));

    const empty = await translation.translate({ modelId: 'hymt-1.8b', cues: [] });
    assert.deepEqual(empty, { blocks: [], needsReview: false });

    await assert.rejects(
      translation.downloadModel('missing'),
      error => error.code === 'unknown_model',
    );
    await translation.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
