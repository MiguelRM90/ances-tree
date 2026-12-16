/**
 * Import strategy chooser.
 *
 * The app always asks and never decides on its own (storage.md, merge on
 * import). The dialog shows what is actually inside the archive first, so the
 * choice is made with the numbers in view rather than blind.
 */

import { el, emit, formatBytes } from '../dom.js';
import { base, sheet } from '../styles/sheets.js';
import css from './import-dialog.css?inline';
import { S } from '../../config/strings.js';

const styles = sheet(css);

export class ImportDialog extends HTMLElement {
  #dialog;
  #heading;
  #card;
  #merge;
  #asNewHint;

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.adoptedStyleSheets = [base, styles];
    this.#dialog = this.#build();
    root.append(this.#dialog);
  }

  /**
   * @param {object} inspection  result of storage/archive.js inspectArchive()
   * @param {boolean} canMerge   whether a project is currently open
   */
  open(inspection, canMerge) {
    const title = inspection.manifest?.title ?? S.archive.unnamedArchive;

    this.#heading.textContent = S.archive.importTitle;
    this.#asNewHint.textContent = S.archive.openAsNewHint;
    this.#merge.hidden = !canMerge;

    this.#card.replaceChildren(
      el('span', { class: 'title', text: title }),
      el('span', { class: 'summary', text: S.archive.summary(inspection.counts) }),
      el('span', { class: 'summary', text: formatBytes(inspection.counts.bytes) }),
    );

    this.#dialog.showModal();
  }

  /**
   * @param {object} result  result of storage/archive.js pickAndReadGedcom()
   */
  openGedcom(result) {
    const title = result.project?.project?.title || result.fileName || S.archive.unnamedArchive;
    const meta = [
      typeof result.bytes === 'number' ? formatBytes(result.bytes) : '',
      result.version && result.version !== 'UNKNOWN' ? `GEDCOM ${result.version}` : '',
      result.encoding && result.encoding !== 'UNKNOWN' ? result.encoding : '',
    ]
      .filter(Boolean)
      .join(' · ');

    this.#heading.textContent = S.toolbar.importGedcom;
    this.#asNewHint.textContent = S.archive.openGedcomHint;
    this.#merge.hidden = true;

    const lines = [
      el('span', { class: 'title', text: title }),
      el('span', { class: 'summary', text: S.archive.gedcomSummary(result.counts) }),
      meta ? el('span', { class: 'summary', text: meta }) : null,
      result.warnings?.length > 0
        ? el('span', { class: 'summary', text: S.archive.gedcomWarnings(result.warnings.length) })
        : null,
    ].filter(Boolean);

    this.#card.replaceChildren(...lines);
    this.#dialog.showModal();
  }

  close() {
    this.#dialog.close();
  }

  #build() {
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'import-title');

    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.close();
    });

    this.#heading = el('h2', { text: S.archive.importTitle, attrs: { id: 'import-title' } });
    this.#card = el('div', { class: 'card' });

    const merge = choiceButton(S.archive.mergeHere, S.archive.mergeHint);
    const asNew = choiceButton(S.archive.openAsNew, S.archive.openAsNewHint);
    this.#merge = merge;
    this.#asNewHint = asNew.querySelector('.hint');

    merge.addEventListener('click', () => {
      this.close();
      emit(this, 'import:merge');
    });
    asNew.addEventListener('click', () => {
      this.close();
      emit(this, 'import:new');
    });

    const choices = el('div', { class: 'choices', children: [merge, asNew] });

    const cancel = el('button', { text: S.editor.cancel, attrs: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());

    dialog.append(
      el('div', {
        class: 'body',
        children: [
          this.#heading,
          this.#card,
          el('p', { class: 'summary', text: S.archive.chooseStrategy }),
          choices,
        ],
      }),
      el('footer', { children: [cancel] }),
    );

    return dialog;
  }
}

function choiceButton(label, hint) {
  return el('button', {
    class: 'choice',
    attrs: { type: 'button' },
    children: [
      el('span', { class: 'label', text: label }),
      el('span', { class: 'hint', text: hint }),
    ],
  });
}

customElements.define('import-dialog', ImportDialog);
