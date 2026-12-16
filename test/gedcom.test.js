import { expect } from '@open-wc/testing';
import { exportGedcom } from '../src/domain/gedcom/export.js';
import {
  createParentChild,
  createMediaObject,
  mediaLink,
  ParentType,
  Certainty,
  UnionType,
  MediaKind,
  MediaRole,
  Sex,
} from '../src/domain/model/factories.js';
import { parseDate } from '../src/domain/date/parse.js';
import {
  minimalFamily,
  mixedAdoptionFamily,
  familyWithPlaceholder,
  person,
  project,
} from './fixtures/families.js';

// Fixed so the header date does not make the output vary between runs.
const AT = new Date(Date.UTC(2026, 7, 15));

const write = (data) => exportGedcom(data, { now: AT });
const lines = (text) => text.split('\r\n');
const has = (text, line) => lines(text).includes(line);

describe('GEDCOM export', () => {
  it('writes a well-formed 5.5.1 skeleton', () => {
    const { data } = minimalFamily();
    const text = write(data);

    expect(lines(text)[0]).to.equal('0 HEAD');
    expect(has(text, '2 VERS 5.5.1')).to.equal(true);
    expect(has(text, '2 FORM LINEAGE-LINKED')).to.equal(true);
    expect(has(text, '1 CHAR UTF-8')).to.equal(true);
    expect(has(text, '1 DATE 15 AUG 2026')).to.equal(true);
    expect(has(text, '0 TRLR')).to.equal(true);
  });

  // GEDCOM files are CRLF-terminated, including the final line.
  it('uses CRLF line endings throughout', () => {
    const text = write(minimalFamily().data);
    expect(text.endsWith('\r\n')).to.equal(true);
    expect(text.includes('\n\n')).to.equal(false);
  });

  it('writes names with the surname between slashes', () => {
    const text = write(minimalFamily().data);
    expect(has(text, '1 NAME Father /Doe/')).to.equal(true);
    expect(has(text, '2 GIVN Father')).to.equal(true);
    expect(has(text, '2 SURN Doe')).to.equal(true);
  });

  it('keeps the raw genealogical date exactly as written', () => {
    const subject = person('X', { born: 'ABT 1885', died: 'BET 1950 AND 1955' });
    const text = write(project({ persons: [subject] }));

    expect(has(text, '2 DATE ABT 1885')).to.equal(true);
    expect(has(text, '2 DATE BET 1950 AND 1955')).to.equal(true);
  });

  it('links parents and children through a family record', () => {
    const text = write(minimalFamily().data);

    expect(has(text, '1 HUSB @I1@')).to.equal(true);
    expect(has(text, '1 WIFE @I2@')).to.equal(true);
    expect(has(text, '1 CHIL @I3@')).to.equal(true);
    expect(lines(text).filter((l) => l === '1 CHIL @I3@')).to.have.lengthOf(1);
    expect(has(text, '1 FAMC @F1@')).to.equal(true);
    expect(has(text, '1 FAMS @F1@')).to.equal(true);
  });

  it('preserves calendar escapes on DATE while escaping literal at-signs', () => {
    const subject = person('X', { born: '@#DJULIAN@ 15 MAR 1582' });
    subject.notes = 'Contact user@example.com';
    const text = write(project({ persons: [subject] }));

    expect(has(text, '2 DATE @#DJULIAN@ 15 MAR 1582')).to.equal(true);
    expect(has(text, '1 NOTE Contact user@@example.com')).to.equal(true);
  });

  it('does not split surrogate pairs across CONC boundaries', () => {
    const subject = person('X');
    subject.notes = `${'a'.repeat(123)}𐐷${'b'.repeat(50)}`;
    const text = write(project({ persons: [subject] }));

    for (const line of lines(text)) {
      // An unpaired surrogate would serialize to U+FFFD or match high/low孤立 surrogates
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(line),
      ).to.equal(false);
    }
  });

  /**
   * The one place GEDCOM cannot hold what the model does: PEDI belongs to the
   * FAMC link, so it is shared by both parents. The export picks the pedigree
   * and the loss is documented rather than hidden (gedcom-mapping.md).
   */
  it('writes a pedigree for the family link', () => {
    const text = write(mixedAdoptionFamily().data);
    expect(lines(text).some((l) => l.startsWith('2 PEDI '))).to.equal(true);
  });

  it('carries certainty as an extension tag', () => {
    const parent = person('P', { born: '1900' });
    const child = person('C', { born: '1930' });
    const data = project({
      persons: [parent, child],
      parentChildren: [
        createParentChild({
          parentId: parent.id,
          childId: child.id,
          type: ParentType.ADOPTED,
          certainty: Certainty.DISPUTED,
        }),
      ],
    });

    const text = write(data);
    expect(has(text, '2 PEDI adopted')).to.equal(true);
    expect(has(text, '2 _CERT DISPUTED')).to.equal(true);
  });

  // The usual convention for "someone was here and we do not know who".
  it('emits a placeholder person without a NAME', () => {
    const { ghost, data } = familyWithPlaceholder();
    const text = write(data);

    const at = lines(text).findIndex((l) => l.endsWith(' INDI') && l.includes('@I2@'));
    expect(data.persons[1].id).to.equal(ghost.id);
    expect(lines(text)[at + 1]).to.not.contain('NAME');
  });

  it('writes an unmarried union as a family with no marriage event', () => {
    const a = person('A', { sex: Sex.MALE, born: '1900' });
    const b = person('B', { sex: Sex.FEMALE, born: '1902' });
    const data = project({
      persons: [a, b],
      unions: [
        {
          id: 'u1',
          partner1Id: a.id,
          partner2Id: b.id,
          type: UnionType.PARTNERS,
          startDate: null,
          endDate: null,
          notes: '',
        },
      ],
    });

    const text = write(data);
    expect(has(text, '1 MARR')).to.equal(false);
    expect(has(text, '1 _UTYPE PARTNERS')).to.equal(true);
  });

  // 5.5.1 caps a line at 255 characters.
  it('splits a long note across CONC continuations', () => {
    const subject = person('X');
    subject.notes = 'a'.repeat(700);
    const text = write(project({ persons: [subject] }));

    expect(lines(text).filter((l) => l.startsWith('2 CONC ')).length).to.be.at.least(2);
    for (const line of lines(text)) expect(line.length).to.be.at.most(255);
  });

  it('turns real line breaks into CONT', () => {
    const subject = person('X');
    subject.notes = 'first\nsecond';
    const text = write(project({ persons: [subject] }));

    expect(has(text, '1 NOTE first')).to.equal(true);
    expect(has(text, '2 CONT second')).to.equal(true);
  });

  it('says when HUSB and WIFE were assigned by order rather than by sex', () => {
    const a = person('A', { sex: Sex.MALE, born: '1900' });
    const b = person('B', { sex: Sex.MALE, born: '1902' });
    const data = project({
      persons: [a, b],
      unions: [
        {
          id: 'u1',
          partner1Id: a.id,
          partner2Id: b.id,
          type: UnionType.MARRIED,
          startDate: null,
          endDate: null,
          notes: '',
        },
      ],
    });

    expect(write(data)).to.contain('HUSB/WIFE assigned by record order');
  });

  it('produces nothing but a header and trailer for an empty project', () => {
    const text = write(project({}));
    expect(lines(text)[0]).to.equal('0 HEAD');
    expect(has(text, '0 TRLR')).to.equal(true);
  });

  describe('GEDCOM 7.0 export', () => {
    const write7 = (data) => exportGedcom(data, { now: AT, version: '7.0' });

    it('emits a strict GEDCOM 7.0 header without CHAR or FORM', () => {
      const text = write7(minimalFamily().data);

      expect(has(text, '2 VERS 7.0')).to.equal(true);
      expect(has(text, '1 CHAR UTF-8')).to.equal(false);
      expect(has(text, '2 FORM LINEAGE-LINKED')).to.equal(false);
      expect(has(text, '1 SCHMA')).to.equal(false);
      expect(has(text, '2 PEDI BIRTH')).to.equal(true);
    });

    it('declares used extension tags under 1 SCHMA after 1 SOUR', () => {
      const p = person('Ana', { sex: Sex.FEMALE, born: '1980' });
      p.secondLastName = 'López';
      const text = write7(project({ persons: [p] }));

      expect(has(text, '1 SCHMA')).to.equal(true);
      expect(lines(text).some((l) => l.startsWith('2 TAG _SURN2 https://'))).to.equal(true);
      expect(lines(text).indexOf('1 SOUR AncesTree')).to.be.below(lines(text).indexOf('1 SCHMA'));
    });

    it('uses uppercase AKA, IANA media types, leading-only @ escaping, and CONT without CONC', () => {
      const subject = person('Ada', { sex: Sex.FEMALE, born: '1815' });
      subject.alsoKnownAs = ['Countess of Lovelace'];
      subject.notes = `email@example.com\n@handle\n${'word '.repeat(80).trim()}`;
      const photo = createMediaObject({
        kind: MediaKind.PHOTO,
        path: 'photos/a1/ada.jpg',
        mime: 'image/jpeg',
        hash: 'sha256-1',
        bytes: 10,
        links: [mediaLink(subject.id, MediaRole.PORTRAIT)],
      });
      const text = write7(project({ persons: [subject], media: [photo] }));

      expect(has(text, '2 TYPE AKA')).to.equal(true);
      expect(has(text, '2 FORM image/jpeg')).to.equal(true);
      expect(has(text, '1 NOTE email@example.com')).to.equal(true);
      expect(has(text, '2 CONT @@handle')).to.equal(true);
      expect(lines(text).some((l) => l.includes('CONC'))).to.equal(false);
    });

    it('exports free-text dates with DATE + PHRASE and omits empty NAME on nameless dated records', () => {
      const datedNameless = person('', { born: 'Circa spring' });
      datedNameless.firstName = '';
      datedNameless.lastName = '';
      datedNameless.birth = { date: parseDate('Circa spring'), place: '' };

      const text = write7(project({ persons: [datedNameless] }));
      expect(has(text, '1 NAME //')).to.equal(false);
      expect(has(text, '2 DATE')).to.equal(true);
      expect(has(text, '3 PHRASE Circa spring')).to.equal(true);
    });
  });
});
