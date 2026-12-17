// A lesson screen as the board draws it. Shared by the preview page (browser) and a call in lesson mode (server),
// so both put up exactly the same page. No Node imports: this file is bundled into the preview page.
import {applyOp, emptyScene, loose} from './board-scene.mjs';

/** The board scene of one screen, as a call puts it up (a lesson page: `lesson: true`). */
export function screenScene(screen, serial = 1) {
  let scene = {...emptyScene(), serial: serial - 1};
  scene = applyOp(scene, {op: 'scene', title: screen.title, lesson: true});
  for (const block of screen.blocks) scene = applyOp(scene, {op: 'put', block});
  return scene;
}
/** The board operations that put one screen up (for director.present). */
export const screenOps = screen => [{op: 'scene', title: screen.title, lesson: true}, ...screen.blocks.map(block => ({op: 'put', block}))];

/** The script of a screen as one text (what the reveal follows), and where each sentence starts in it. */
export function screenScript(screen) {
  let text = '';
  const starts = [];
  for (const line of screen.say) { starts.push(Array.from(text).length); text += line; }
  return {text, starts};
}

/**
 * What changed between two versions of a page, block by block: {id: 'new' | 'changed'}, and the ids that went.
 * The board marks these so an edit made while the class watches is seen being made.
 */
export function pageEdits(before, after) {
  const old = new Map((before?.blocks ?? []).map(block => [block.id, JSON.stringify(withoutQuotes(block))]));
  const edits = {};
  for (const block of after?.blocks ?? []) {
    const was = old.get(block.id);
    if (was === undefined) edits[block.id] = 'new';
    else if (was !== JSON.stringify(withoutQuotes(block))) edits[block.id] = 'changed';
  }
  const gone = [...old.keys()].filter(id => !(after?.blocks ?? []).some(block => block.id === id));
  return {edits, gone};
}
// (Anchors move whenever the script is reworded; the page itself did not change for that.)
const withoutQuotes = value => JSON.parse(JSON.stringify(value, (key, item) => key === 'q' ? undefined : item));

/** Whether a sentence names the words a piece hangs on (for the preview's sentence-by-sentence play). */
export const sentenceHas = (sentence, quote) => Boolean(quote) && loose(sentence).includes(loose(quote).slice(0, 4));
