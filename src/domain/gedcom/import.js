/**
 * GEDCOM records -> project (gedcom-mapping.md).
 *
 * The JSON model is richer than the format, so this direction is lossy in the
 * other sense: a FAM says two people are the parents of a child but pins one
 * pedigree on the pair, and the model wants one per parent. What arrives is
 * split faithfully and what cannot be known is left at its default rather than
 * guessed.
 *
 * Pure: records in, project out. Nothing touches the disk.
 */

import { parseGedcom, child, children, childValue } from './parser.js';
import { parseDate } from '../date/parse.js';
import { isCountryCode } from '../model/countries.js';
import { safeMediaPath } from '../model/schema.js';
import {
  createProject,
  createPerson,
  createUnion,
  createParentChild,
  createMediaObject,
  mediaLink,
  ParentType,
  UnionType,
  Certainty,
  MediaKind,
  MediaRole,
  Sex,
} from '../model/factories.js';

const VOID_PTR = '@VOID@';
const isRealXref = (xref) => Boolean(xref) && xref !== VOID_PTR;

/** PEDI back into the model's link types. */
const PEDIGREE = {
  birth: ParentType.BIOLOGICAL,
  adopted: ParentType.ADOPTED,
  foster: ParentType.FOSTER,
  sealing: ParentType.BIOLOGICAL,
};

/**
 * @param {string} text     the whole .ged file
 * @param {{title?: string}} [options]
 * @returns {{project: object, warnings: Array<{reason: string, line?: number, text?: string}>,
 *            counts: object, encoding: string, version: string, hasHeader: boolean}}
 */
export function importGedcom(text, { title = 'Imported family' } = {}) {
  const { records, errors, encoding, version } = parseGedcom(text);
  const warnings = errors.map((error) => ({ ...error }));

  const project = createProject({ title });
  const head = records.find((r) => r.tag === 'HEAD');
  const noteTitle = childValue(head, 'NOTE').trim();
  if (noteTitle && title === 'Imported family') {
    project.project.title = noteTitle;
  }

  const personByRecord = new Map();
  const personByXref = new Map();
  const noteByXref = new Map();

  for (const record of records.filter(
    (r) => (r.tag === 'NOTE' || r.tag === 'SNOTE') && isRealXref(r.xref),
  )) {
    noteByXref.set(record.xref, record.value);
  }

  // --- People ---------------------------------------------------------------
  for (const record of records.filter((r) => r.tag === 'INDI')) {
    const person = readIndividual(record, { warnings, noteByXref });
    personByRecord.set(record, person);
    if (isRealXref(record.xref)) personByXref.set(record.xref, person);
    project.persons.push(person);
  }

  // --- Media ----------------------------------------------------------------
  const mediaByXref = new Map();
  for (const record of records.filter((r) => r.tag === 'OBJE' && isRealXref(r.xref))) {
    const item = readObject(record);
    if (!item) continue;
    mediaByXref.set(record.xref, item);
    project.media.push(item);
  }

  attachMedia(records, personByRecord, mediaByXref, project);

  // --- Families -------------------------------------------------------------
  const unionByXref = new Map();
  for (const record of records.filter((r) => r.tag === 'FAM')) {
    readFamily(record, { project, personByXref, unionByXref, noteByXref });
  }

  // FAMC lives on the individual and carries the pedigree, so the parent links
  // are built from that side first, and any CHIL pointers on FAM that were not
  // reciprocated by a FAMC are filled in afterwards.
  const linkedPairs = new Set();
  const disprovenPairs = new Set();

  for (const record of records.filter((r) => r.tag === 'INDI')) {
    const person = personByRecord.get(record);
    const adoptedByFamily = readAdoptions(record);
    const seenFamc = new Set();

    for (const famc of children(record, 'FAMC')) {
      if (!isRealXref(famc.value)) continue;

      const family = unionByXref.get(famc.value);
      if (!family) {
        warnings.push({ reason: 'UNKNOWN_FAMILY', line: famc.line, text: famc.value });
        continue;
      }

      seenFamc.add(famc.value);

      const stat = childValue(famc, 'STAT').trim().toUpperCase();
      if (stat === 'DISPROVEN') {
        for (const parentId of family.parentIds) {
          const key = `${parentId}:${person.id}`;
          if (!linkedPairs.has(key)) disprovenPairs.add(key);
        }
        continue;
      }

      const rel = childValue(famc, '_REL').toUpperCase();
      const baseType =
        rel === ParentType.STEP || rel === ParentType.GUARDIAN
          ? rel
          : (PEDIGREE[childValue(famc, 'PEDI').toLowerCase()] ?? ParentType.BIOLOGICAL);

      const certRaw = childValue(famc, '_CERT');
      const certainty = certRaw
        ? readCertainty(certRaw)
        : stat === 'CHALLENGED'
          ? Certainty.DISPUTED
          : Certainty.CONFIRMED;

      const adoptedSides = adoptedByFamily.get(famc.value);

      // One edge per parent: the format pins one pedigree on the couple, so
      // both parents get the same one unless GEDCOM 7.0 ADOP.FAMC.ADOP
      // specifies HUSB or WIFE individually.
      for (const parentId of family.parentIds) {
        const key = `${parentId}:${person.id}`;
        if (linkedPairs.has(key)) continue;
        linkedPairs.add(key);

        const adoptedHere =
          adoptedSides &&
          ((parentId === family.husbandId && adoptedSides.has('HUSB')) ||
            (parentId === family.wifeId && adoptedSides.has('WIFE')));
        const type = adoptedHere ? ParentType.ADOPTED : baseType;

        project.parentChildren.push(
          createParentChild({
            parentId,
            childId: person.id,
            unionId: family.unionId,
            type,
            certainty,
          }),
        );
      }
    }

    for (const [famXref, adoptedSides] of adoptedByFamily) {
      if (seenFamc.has(famXref)) continue;
      const family = unionByXref.get(famXref);
      if (!family) continue;

      for (const parentId of family.parentIds) {
        const key = `${parentId}:${person.id}`;
        if (linkedPairs.has(key) || disprovenPairs.has(key)) continue;

        const adoptedHere =
          (parentId === family.husbandId && adoptedSides.has('HUSB')) ||
          (parentId === family.wifeId && adoptedSides.has('WIFE'));
        if (!adoptedHere) continue;

        linkedPairs.add(key);
        project.parentChildren.push(
          createParentChild({
            parentId,
            childId: person.id,
            unionId: family.unionId,
            type: ParentType.ADOPTED,
            certainty: Certainty.CONFIRMED,
          }),
        );
      }
    }
  }

  for (const record of records.filter((r) => r.tag === 'FAM')) {
    const family = unionByXref.get(record.xref);
    if (!family || family.parentIds.length === 0) continue;

    for (const chil of children(record, 'CHIL')) {
      if (!isRealXref(chil.value)) continue;
      const childPerson = personByXref.get(chil.value);
      if (!childPerson) continue;

      for (const parentId of family.parentIds) {
        const key = `${parentId}:${childPerson.id}`;
        if (linkedPairs.has(key) || disprovenPairs.has(key)) continue;
        linkedPairs.add(key);

        project.parentChildren.push(
          createParentChild({
            parentId,
            childId: childPerson.id,
            unionId: family.unionId,
            type: ParentType.BIOLOGICAL,
            certainty: Certainty.CONFIRMED,
          }),
        );
      }
    }
  }

  project.settings.focalPersonId = project.persons[0]?.id ?? null;

  return {
    project,
    warnings,
    encoding,
    version,
    hasHeader: Boolean(head),
    counts: {
      persons: project.persons.length,
      unions: project.unions.length,
      parentChildren: project.parentChildren.length,
      media: project.media.length,
    },
  };
}

// --- Individuals -----------------------------------------------------------

function readIndividual(record, { warnings, noteByXref }) {
  const name = child(record, 'NAME');
  const { firstName, lastName, secondLastName } = readName(name);

  const nationality = childValue(record, 'NATI').toUpperCase();
  const birth = readEvent(child(record, 'BIRT'));
  const death = readEvent(child(record, 'DEAT'));
  const notes = readNotes(record, noteByXref);

  return createPerson({
    firstName,
    lastName,
    secondLastName,
    alsoKnownAs: children(record, 'NAME')
      .slice(1)
      .map((alias) => alias.value.replace(/\//g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean),
    sex: readSex(childValue(record, 'SEX'), record, warnings),
    nationality: isCountryCode(nationality) ? nationality : '',
    birth,
    death,
    // A record with no name, dates, or notes is the usual way of saying
    // "somebody was here and we do not know who".
    isPlaceholder: !name && !birth && !death && !notes,
    notes,
  });
}

function readAdoptions(record) {
  const byFamily = new Map();
  for (const adop of children(record, 'ADOP')) {
    const famc = child(adop, 'FAMC');
    if (!famc || !isRealXref(famc.value)) continue;

    const side = (childValue(famc, 'ADOP') || 'BOTH').trim().toUpperCase();
    const sides = byFamily.get(famc.value) ?? new Set();
    if (side === 'HUSB' || side === 'BOTH') sides.add('HUSB');
    if (side === 'WIFE' || side === 'BOTH') sides.add('WIFE');
    byFamily.set(famc.value, sides);
  }
  return byFamily;
}

function readNotes(record, noteByXref, ignoreText = '') {
  if (!record) return '';
  return record.children
    .filter((node) => node.tag === 'NOTE' || node.tag === 'SNOTE')
    .map((note) => {
      if (note.value === VOID_PTR) return '';
      if (noteByXref?.has(note.value)) return noteByXref.get(note.value);
      if (note.tag === 'SNOTE' && /^@[^@\s]+@$/.test(note.value.trim())) return '';
      return note.value;
    })
    .filter((text) => text !== '' && text !== ignoreText)
    .join('\n\n');
}

/**
 * `Juan /García Pérez/` — given names outside the slashes, surnames within.
 *
 * The two surnames are NOT split on the space. "De la Fuente" and
 * "García Pérez" are indistinguishable, and guessing wrong would quietly
 * corrupt somebody's line, so everything lands in the first surname unless our
 * own `_SURN2` extension says otherwise.
 */
function readName(node) {
  if (!node) return { firstName: '', lastName: '', secondLastName: '' };

  const match = /^([^/]*)\/([^/]*)\/?(.*)$/.exec(node.value);
  const given = (match ? match[1] : node.value).trim();
  const slashSurnames = (match ? match[2] : '').trim();
  const tagSurnames = [childValue(node, 'SPFX').trim(), childValue(node, 'SURN').trim()]
    .filter(Boolean)
    .join(' ');
  const surnames = slashSurnames || tagSurnames;

  const second = childValue(node, '_SURN2').trim();
  const first =
    second && surnames.endsWith(second) ? surnames.slice(0, -second.length).trim() : surnames;

  return {
    firstName: childValue(node, 'GIVN').trim() || given,
    lastName: first,
    secondLastName: second,
  };
}

function readSex(value, record, warnings) {
  const code = value.trim().toUpperCase();
  if (Object.values(Sex).includes(code)) return code;
  if (code !== '') warnings.push({ reason: 'UNKNOWN_SEX', line: record.line, text: code });
  return Sex.UNKNOWN;
}

function readDateNode(dateNode) {
  if (!dateNode) return null;
  const raw = dateNode.value || childValue(dateNode, 'PHRASE');
  return parseDate(raw);
}

function readEvent(node) {
  if (!node) return null;

  const dateNode = child(node, 'DATE');
  const raw = dateNode ? dateNode.value || childValue(dateNode, 'PHRASE') : '';
  const place = childValue(node, 'PLAC');
  if (!raw && !place) return null;

  return { date: parseDate(raw), place };
}

const readCertainty = (value) =>
  Object.values(Certainty).includes(value.toUpperCase())
    ? value.toUpperCase()
    : Certainty.CONFIRMED;

// --- Families --------------------------------------------------------------

function readFamily(record, { project, personByXref, unionByXref, noteByXref }) {
  const husbandNode = children(record, 'HUSB').find((c) => isRealXref(c.value));
  const wifeNode = children(record, 'WIFE').find((c) => isRealXref(c.value));
  const husband = husbandNode ? (personByXref.get(husbandNode.value) ?? null) : null;
  const wife = wifeNode ? (personByXref.get(wifeNode.value) ?? null) : null;

  const parents = [];
  for (const node of [...children(record, 'HUSB'), ...children(record, 'WIFE')]) {
    if (!isRealXref(node.value)) continue;
    const partner = personByXref.get(node.value);
    if (partner && !parents.some((existing) => existing.id === partner.id)) {
      parents.push(partner);
    }
  }
  const pair = parents.slice(0, 2);

  if (pair.length === 0) {
    if (isRealXref(record.xref)) {
      unionByXref.set(record.xref, { unionId: null, parentIds: [], husbandId: null, wifeId: null });
    }
    return;
  }

  // A family with a single parent is a real thing — an unknown spouse — and
  // does not become a union: a union needs two people.
  if (pair.length === 1) {
    if (isRealXref(record.xref)) {
      unionByXref.set(record.xref, {
        unionId: null,
        parentIds: [pair[0].id],
        husbandId: husband?.id ?? null,
        wifeId: wife?.id ?? null,
      });
    }
    return;
  }

  const marriage = child(record, 'MARR');
  const divorce = child(record, 'DIV');
  const declared = childValue(record, '_UTYPE');

  const union = createUnion({
    partner1Id: pair[0].id,
    partner2Id: pair[1].id,
    // Our own export writes _UTYPE; anything else is read the standard way,
    // where the presence of a MARR event is what makes it a marriage.
    type: Object.values(UnionType).includes(declared)
      ? declared
      : marriage
        ? UnionType.MARRIED
        : UnionType.UNKNOWN,
    startDate: marriage ? readDateNode(child(marriage, 'DATE')) : null,
    endDate: divorce ? (readDateNode(child(divorce, 'DATE')) ?? parseDate('')) : null,
    notes: readNotes(record, noteByXref, 'HUSB/WIFE assigned by record order, not by sex.'),
  });

  project.unions.push(union);
  if (isRealXref(record.xref)) {
    unionByXref.set(record.xref, {
      unionId: union.id,
      parentIds: pair.map((p) => p.id),
      husbandId: husband?.id ?? null,
      wifeId: wife?.id ?? null,
    });
  }
}

// --- Media -----------------------------------------------------------------

const DOC_EXTS = new Set([
  'pdf',
  'docx',
  'doc',
  'xlsx',
  'xls',
  'odt',
  'ods',
  'pptx',
  'ppt',
  'txt',
  'csv',
  'rtf',
]);

const DOC_MIMES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/ms-excel',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/ms-powerpoint',
  txt: 'text/plain',
  csv: 'text/csv',
  rtf: 'application/rtf',
};

function readObject(record) {
  const file = child(record, 'FILE');
  if (!file?.value) return null;

  const path = safeMediaPath(file.value);
  if (!path) return null;

  const form = childValue(file, 'FORM').toLowerCase() || childValue(record, 'FORM').toLowerCase();
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const isDoc =
    DOC_EXTS.has(form) ||
    DOC_EXTS.has(ext) ||
    path.startsWith('documents/') ||
    (form.includes('/') && !form.startsWith('image/'));

  const mime = form.includes('/')
    ? form
    : isDoc
      ? DOC_MIMES[form] || DOC_MIMES[ext] || 'application/octet-stream'
      : `image/${form || 'jpeg'}`;

  const takenRaw = readObjectDate(record, file);

  return createMediaObject({
    kind: isDoc ? MediaKind.DOCUMENT : MediaKind.PHOTO,
    path,
    hash: childValue(record, '_HASH'),
    mime,
    bytes: 0,
    caption: childValue(file, 'TITL') || childValue(record, 'TITL'),
    takenDate: takenRaw ? parseDate(takenRaw) : null,
  });
}

function readObjectDate(record, file) {
  const directDate = childValue(file, 'DATE') || childValue(record, 'DATE');
  if (directDate) return directDate;

  for (const note of children(record, 'NOTE')) {
    const match = /^Taken\s+(.+)$/i.exec(note.value.trim());
    if (match) return match[1].trim();
  }
  return '';
}

function attachMedia(records, personByRecord, mediaByXref, project) {
  for (const record of records.filter((r) => r.tag === 'INDI')) {
    const person = personByRecord.get(record);
    if (!person) continue;

    for (const reference of children(record, 'OBJE')) {
      if (reference.value === VOID_PTR) continue;
      let item = mediaByXref.get(reference.value);
      if (!item && !reference.value) {
        item = readObject(reference);
        if (item) project.media.push(item);
      }
      if (!item) continue;

      const role = childValue(reference, '_ROLE');
      item.links.push(
        mediaLink(
          person.id,
          role === MediaRole.PORTRAIT ? MediaRole.PORTRAIT : MediaRole.ATTACHMENT,
        ),
      );
    }
  }
}
