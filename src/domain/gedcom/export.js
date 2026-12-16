/**
 * GEDCOM 5.5.1 & 7.0 export (gedcom-mapping.md).
 *
 * Pure: project in, text out. No DOM, no disk.
 *
 * The JSON is the source of truth and this is a projection of it. The export
 * loses information, and which information is documented rather than hidden:
 * certainty, the exact flavour of an unmarried union, media roles and hashes
 * survive only as `_` extension tags that other applications ignore.
 *
 * 5.5.1 is the default because every existing genealogy application reads it;
 * 7.0 is available for strict FamilySearch GEDCOM 7.0 interoperability.
 */

import { ParentType, UnionType, Certainty, MediaKind } from '../model/factories.js';

const APP = 'AncesTree';
const MAX_LINE = 248; // 255 minus room for the level and tag of a CONC

const EXTENSION_URIS = {
  _SURN2: 'https://github.com/MiguelRM90/ances-tree/terms#surn2',
  _CERT: 'https://github.com/MiguelRM90/ances-tree/terms#certainty',
  _REL: 'https://github.com/MiguelRM90/ances-tree/terms#relation',
  _UTYPE: 'https://github.com/MiguelRM90/ances-tree/terms#unionType',
  _ROLE: 'https://github.com/MiguelRM90/ances-tree/terms#mediaRole',
  _HASH: 'https://github.com/MiguelRM90/ances-tree/terms#mediaHash',
};

/** ParentChild.type -> the PEDI value 5.5.1 / 7.0 understands. */
const PEDIGREE = {
  [ParentType.BIOLOGICAL]: 'birth',
  [ParentType.ADOPTED]: 'adopted',
  [ParentType.FOSTER]: 'foster',
  [ParentType.STEP]: 'foster',
  [ParentType.GUARDIAN]: 'foster',
};

/**
 * @param {object} project
 * @param {{now?: Date, version?: string}} [options]
 * @returns {string} the full GEDCOM file
 */
export function exportGedcom(project, { now = new Date(), version = '5.5.1' } = {}) {
  const isV7 = String(version).startsWith('7.');
  const out = new Writer({ isV7 });
  const xref = buildXrefs(project);
  const families = buildFamilies(project);
  const media = buildMediaLinks(project);
  const usedExtensions = isV7 ? collectUsedExtensions(project, families, media) : [];

  writeHeader(out, project, now, { isV7, usedExtensions });

  for (const person of project.persons) {
    writeIndividual(out, person, { project, xref, families, media, isV7 });
  }

  for (const family of families.all) {
    writeFamily(out, family, { project, xref, isV7 });
  }

  for (const item of project.media) {
    writeObject(out, item, xref, isV7);
  }

  out.line(0, 'TRLR');
  return out.toString();
}

function collectUsedExtensions(project, families, media) {
  const used = new Set();

  for (const person of project.persons) {
    if (person.secondLastName) used.add('_SURN2');
    for (const [, { links }] of groupByFamily(families.childFamilies.get(person.id))) {
      const link = links.find((l) => l.type === ParentType.BIOLOGICAL) ?? links[0];
      if (link.certainty !== Certainty.CONFIRMED) used.add('_CERT');
      if (link.type === ParentType.STEP || link.type === ParentType.GUARDIAN) used.add('_REL');
    }
    for (const item of media.get(person.id) ?? []) {
      if (item.role) used.add('_ROLE');
    }
  }

  for (const family of families.all) {
    if (family.union && family.union.type !== UnionType.MARRIED) used.add('_UTYPE');
  }

  for (const item of project.media) {
    if (item.hash) used.add('_HASH');
  }

  return Object.keys(EXTENSION_URIS).filter((tag) => used.has(tag));
}

// --- Cross-reference ids ---------------------------------------------------

/**
 * GEDCOM identifies records by @I1@-style pointers. They are generated per
 * export and never stored: the model's UUIDs are the real identity, and
 * keeping a stable mapping between the two would buy nothing.
 */
function buildXrefs(project) {
  const map = new Map();
  project.persons.forEach((person, index) => map.set(person.id, `@I${index + 1}@`));
  project.media.forEach((item, index) => map.set(item.id, `@O${index + 1}@`));
  return map;
}

/**
 * GEDCOM groups parenthood by family; the model records one edge per parent.
 * Edges are gathered back into families here, and edges with no union get a
 * synthetic family with a single parent.
 */
function buildFamilies(project) {
  const byUnion = new Map();
  const all = [];

  for (const union of project.unions) {
    const family = {
      xref: `@F${all.length + 1}@`,
      union,
      parentIds: [union.partner1Id, union.partner2Id],
      children: [],
    };
    byUnion.set(union.id, family);
    all.push(family);
  }

  const soloByParent = new Map();

  for (const link of project.parentChildren) {
    const family = link.unionId ? byUnion.get(link.unionId) : null;

    if (family) {
      family.children.push(link);
      continue;
    }

    let solo = soloByParent.get(link.parentId);
    if (!solo) {
      solo = {
        xref: `@F${all.length + 1}@`,
        union: null,
        parentIds: [link.parentId],
        children: [],
      };
      soloByParent.set(link.parentId, solo);
      all.push(solo);
    }
    solo.children.push(link);
  }

  const childFamilies = new Map();
  const spouseFamilies = new Map();

  for (const family of all) {
    for (const parentId of family.parentIds) push(spouseFamilies, parentId, family);
    for (const link of family.children) push(childFamilies, link.childId, { family, link });
  }

  return { all, childFamilies, spouseFamilies };
}

/** The parent links a child has, gathered per family. */
function groupByFamily(entries = []) {
  const byFamily = new Map();

  for (const { family, link } of entries) {
    let group = byFamily.get(family.xref);
    if (!group) {
      group = { family, links: [] };
      byFamily.set(family.xref, group);
    }
    group.links.push(link);
  }

  return byFamily;
}

/** personId -> the media attached to them, carrying the role of the link. */
function buildMediaLinks(project) {
  const map = new Map();

  for (const item of project.media) {
    for (const link of item.links ?? []) {
      if (link.targetType !== 'person') continue;
      push(map, link.targetId, { ...item, role: link.role });
    }
  }

  return map;
}

// --- Records ---------------------------------------------------------------

function writeHeader(out, project, now, { isV7, usedExtensions }) {
  out.line(0, 'HEAD');
  if (isV7) {
    out.line(1, 'GEDC');
    out.line(2, 'VERS', '7.0');
    out.line(1, 'SOUR', APP);
    out.line(2, 'VERS', project.app?.version ?? '0.0.0');
    out.line(2, 'NAME', APP);
    if (usedExtensions.length > 0) {
      out.line(1, 'SCHMA');
      for (const tag of usedExtensions) {
        out.line(2, 'TAG', `${tag} ${EXTENSION_URIS[tag]}`);
      }
    }
  } else {
    out.line(1, 'SOUR', APP);
    out.line(2, 'VERS', project.app?.version ?? '0.0.0');
    out.line(2, 'NAME', APP);
    out.line(1, 'GEDC');
    out.line(2, 'VERS', '5.5.1');
    out.line(2, 'FORM', 'LINEAGE-LINKED');
    out.line(1, 'CHAR', 'UTF-8');
  }
  out.line(1, 'DATE', gedcomDate(now));
  if (project.project?.title) out.text(1, 'NOTE', project.project.title);
}

function writeIndividual(out, person, { project, xref, families, media, isV7 }) {
  out.line(0, xref.get(person.id), 'INDI');

  // A placeholder (or a nameless person who already carries dates/notes) is
  // emitted without a NAME rather than inventing an empty `1 NAME //`.
  const hasName = Boolean(person.firstName || person.lastName || person.secondLastName);
  const needsEmptyName =
    !hasName && !person.isPlaceholder && !person.birth && !person.death && !person.notes;

  if (hasName || needsEmptyName) {
    // GEDCOM has one surname field, so the two go into it separated by a
    // space, which is how a Spanish name is written anyway. _SURN2 keeps the
    // split so our own import can restore it; other applications ignore it and
    // still read a correct full name.
    const surnames = [person.lastName, person.secondLastName].filter(Boolean).join(' ');
    const fullName = surnames
      ? `${person.firstName} /${surnames}/`.trim()
      : person.firstName.trim() || '//';

    out.line(1, 'NAME', fullName);
    if (person.firstName) out.line(2, 'GIVN', person.firstName);
    if (surnames) out.line(2, 'SURN', surnames);
    if (person.secondLastName) out.line(2, '_SURN2', person.secondLastName);
  }

  for (const alias of person.alsoKnownAs ?? []) {
    out.line(1, 'NAME', alias);
    out.line(2, 'TYPE', isV7 ? 'AKA' : 'aka');
  }

  out.line(1, 'SEX', person.sex);

  // NATI is a standard 5.5.1 attribute, so other applications understand it.
  if (person.nationality) out.line(1, 'NATI', person.nationality);

  writeEvent(out, 'BIRT', person.birth, isV7);
  writeEvent(out, 'DEAT', person.death, isV7);

  if (person.notes) out.text(1, 'NOTE', person.notes);

  const adoptions = [];

  // FAMC: the families this person is a child in. ONE line per family, not per
  // parent — the model holds an edge per parent, and writing one FAMC for each
  // produced a duplicate pointer to the same family, which is invalid and came
  // back on import as two sets of links.
  for (const [famXref, { family, links }] of groupByFamily(families.childFamilies.get(person.id))) {
    const link = links.find((l) => l.type === ParentType.BIOLOGICAL) ?? links[0];
    const pedi = PEDIGREE[link.type] ?? 'birth';

    out.line(1, 'FAMC', famXref);
    out.line(2, 'PEDI', isV7 ? pedi.toUpperCase() : pedi);
    if (isV7 && link.certainty === Certainty.DISPUTED) out.line(2, 'STAT', 'CHALLENGED');
    if (link.certainty !== Certainty.CONFIRMED) out.line(2, '_CERT', link.certainty);
    if (link.type === ParentType.STEP || link.type === ParentType.GUARDIAN) {
      out.line(2, '_REL', link.type);
    }

    if (isV7 && family.parentIds.length === 2 && links.length === 2) {
      const bio = links.find((l) => l.type === ParentType.BIOLOGICAL);
      const adopted = links.find((l) => l.type === ParentType.ADOPTED);
      if (bio && adopted) {
        const { husband } = spouseOrder(family, project);
        adoptions.push({
          famXref,
          role: adopted.parentId === husband?.id ? 'HUSB' : 'WIFE',
        });
      }
    }
  }

  for (const { famXref, role } of adoptions) {
    out.line(1, 'ADOP');
    out.line(2, 'FAMC', famXref);
    out.line(3, 'ADOP', role);
  }

  for (const family of families.spouseFamilies.get(person.id) ?? []) {
    out.line(1, 'FAMS', family.xref);
  }

  for (const item of media.get(person.id) ?? []) {
    out.line(1, 'OBJE', xref.get(item.id));
    if (item.role) out.line(2, '_ROLE', item.role);
  }

  if (person.updatedAt) {
    out.line(1, 'CHAN');
    out.line(2, 'DATE', gedcomDate(new Date(person.updatedAt)));
  }
}

function spouseOrder(family, project) {
  const parents = family.parentIds.map((id) => project.persons.find((p) => p.id === id));
  const husband = parents.find((p) => p?.sex === 'M') ?? parents[0] ?? null;
  const wife = parents.find((p) => p && p !== husband) ?? null;
  return { parents, husband, wife };
}

function writeFamily(out, family, { project, xref, isV7 }) {
  out.line(0, family.xref, 'FAM');

  // HUSB and WIFE assume a heterosexual marriage. When the sexes do not fit,
  // the partners are written in their stored order and a note says so, rather
  // than the model being bent to suit the format.
  const { parents, husband, wife } = spouseOrder(family, project);

  if (husband) out.line(1, 'HUSB', xref.get(husband.id));
  if (wife) out.line(1, 'WIFE', xref.get(wife.id));

  const ambiguous = parents.length === 2 && !(husband?.sex === 'M' && wife?.sex === 'F');
  if (ambiguous) out.text(1, 'NOTE', 'HUSB/WIFE assigned by record order, not by sex.');

  const seenChildren = new Set();
  for (const link of family.children) {
    if (seenChildren.has(link.childId)) continue;
    seenChildren.add(link.childId);
    out.line(1, 'CHIL', xref.get(link.childId));
  }

  const union = family.union;
  if (!union) return;

  // An unmarried union is a FAM with no MARR event, which is the closest thing
  // 5.5.1/7.0 have. The exact kind survives as an extension for our own round trip.
  if (union.type === UnionType.MARRIED || union.startDate?.raw) {
    if (union.startDate?.raw) {
      out.line(1, 'MARR');
      writeDate(out, 2, union.startDate, isV7);
    } else {
      out.line(1, 'MARR', isV7 ? 'Y' : undefined);
    }
  }

  if (union.endDate) {
    if (union.endDate.raw) {
      out.line(1, 'DIV');
      writeDate(out, 2, union.endDate, isV7);
    } else {
      out.line(1, 'DIV', 'Y');
    }
  }

  if (union.type !== UnionType.MARRIED) out.line(1, '_UTYPE', union.type);
  if (union.notes) out.text(1, 'NOTE', union.notes);
}

function writeObject(out, item, xref, isV7) {
  out.line(0, xref.get(item.id), 'OBJE');
  out.line(1, 'FILE', item.path);
  out.line(2, 'FORM', isV7 ? mimeOf(item) : formatOf(item));
  if (item.caption) out.line(2, 'TITL', item.caption);
  if (item.takenDate?.raw) out.text(1, 'NOTE', `Taken ${item.takenDate.raw}`);
  if (item.hash) out.line(1, '_HASH', item.hash);
}

const mimeOf = (item) => {
  if (item.mime && item.mime.includes('/')) return item.mime;
  return item.kind === MediaKind.DOCUMENT ? 'application/pdf' : 'image/jpeg';
};

const formatOf = (item) => {
  if (item.kind === MediaKind.DOCUMENT) {
    const ext = item.path?.split('.').pop()?.toLowerCase();
    if (
      ext &&
      [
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
      ].includes(ext)
    ) {
      return ext;
    }
    return 'pdf';
  }
  return item.mime?.split('/')[1] ?? 'jpeg';
};

function writeEvent(out, tag, event, isV7) {
  if (!event || (!event.date?.raw && !event.place)) return;
  out.line(1, tag);
  if (event.date?.raw) writeDate(out, 2, event.date, isV7);
  if (event.place) out.line(2, 'PLAC', event.place);
}

const DATE7_PART =
  '(?:(?:GREGORIAN|JULIAN|FRENCH_R|HEBREW|_[A-Z0-9_]+) )?(?:(?:\\d{1,2} )?(?:[A-Z][A-Z0-9_]*|_[A-Z0-9_]+) )?\\d{1,4}(?:\\/\\d{2})?(?: (?:BCE|_[A-Z0-9_]+))?';
const DATE7_RE = new RegExp(
  `^(?:${DATE7_PART}|(?:ABT|CAL|EST|BEF|AFT) ${DATE7_PART}|BET ${DATE7_PART} AND ${DATE7_PART}|FROM ${DATE7_PART}(?: TO ${DATE7_PART})?|TO ${DATE7_PART})$`,
);

const DATE551_PART =
  '(?:@#D(?:GREGORIAN|JULIAN|FRENCH R|HEBREW|ROMAN|UNKNOWN)@ )?(?:(?:\\d{1,2} )?[A-Z][A-Z0-9_]* )?\\d{1,4}(?:\\/\\d{2})?(?: (?:B\\.C\\.|_[A-Z0-9_]+))?';
const DATE551_RE = new RegExp(
  `^(?:${DATE551_PART}|(?:ABT|CAL|EST|BEF|AFT) ${DATE551_PART}|BET ${DATE551_PART} AND ${DATE551_PART}|FROM ${DATE551_PART}(?: TO ${DATE551_PART})?|TO ${DATE551_PART})$`,
);

function toGedcom7Date(raw) {
  return raw
    .trim()
    .replace(/@#DGREGORIAN@/gi, 'GREGORIAN')
    .replace(/@#DJULIAN@/gi, 'JULIAN')
    .replace(/@#DFRENCH R@/gi, 'FRENCH_R')
    .replace(/@#DHEBREW@/gi, 'HEBREW')
    .replace(/\bB\.C\./gi, 'BCE');
}

function writeDate(out, level, date, isV7) {
  if (!date?.raw) return;

  if (isV7) {
    let candidate = toGedcom7Date(date.raw);
    if (date.kind !== 'UNKNOWN') candidate = candidate.toUpperCase();
    if (DATE7_RE.test(candidate)) {
      out.line(level, 'DATE', candidate);
    } else {
      out.line(level, 'DATE');
      out.line(level + 1, 'PHRASE', date.raw);
    }
    return;
  }

  if (date.kind === 'UNKNOWN' && !DATE551_RE.test(date.raw.trim().toUpperCase())) {
    out.text(level, 'NOTE', `Date: ${date.raw}`);
    return;
  }

  out.line(level, 'DATE', date.raw);
}

// --- Writing ---------------------------------------------------------------

const POINTER_TAGS = new Set(['FAMC', 'FAMS', 'OBJE', 'HUSB', 'WIFE', 'CHIL']);
const CALENDAR_ESCAPE = /^(@#D[^@]+@)(.*)$/i;

function escapeGedcomValue(tag, rawValue, isV7) {
  if (POINTER_TAGS.has(tag)) return rawValue;
  if (isV7) return rawValue.replace(/^@/, '@@');
  if (tag === 'DATE') {
    const match = CALENDAR_ESCAPE.exec(rawValue);
    if (match) {
      return `${match[1]}${match[2].replace(/@/g, '@@')}`;
    }
  }
  return rawValue.replace(/@/g, '@@');
}

class Writer {
  #lines = [];
  #isV7;

  constructor({ isV7 = false } = {}) {
    this.#isV7 = isV7;
  }

  /** line(level, tag, value) or line(level, xref, tag) for record starts. */
  line(level, ...parts) {
    const filtered = parts.filter((p) => p !== '' && p !== undefined);
    const isRecordStart = level === 0 && filtered.length === 2 && /^@[IFO]\d+@$/.test(filtered[0]);

    if (!isRecordStart && filtered.length >= 2) {
      const tag = filtered[0];
      const rawValue = String(filtered[1]).replace(/[\r\n]+/g, ' ');
      filtered[1] = escapeGedcomValue(tag, rawValue, this.#isV7);
    }

    const text = [String(level), ...filtered].join(' ');
    this.#lines.push(text);
  }

  /**
   * A value that may be long or contain newlines. 5.5.1 caps a line at 255
   * characters, so continuations are split across CONC; 7.0 has no line limit
   * and uses CONT only.
   */
  text(level, tag, value) {
    const paragraphs = String(value).split(/\r?\n/);

    paragraphs.forEach((paragraph, index) => {
      if (this.#isV7) {
        if (index === 0) this.line(level, tag, paragraph);
        else this.line(level + 1, 'CONT', paragraph);
        return;
      }

      const chunks = split(paragraph, Math.floor(MAX_LINE / 2));
      const first = chunks.shift() ?? '';

      if (index === 0) this.line(level, tag, first);
      else this.line(level + 1, 'CONT', first);

      for (const chunk of chunks) this.line(level + 1, 'CONC', chunk);
    });
  }

  /** GEDCOM files are CRLF-terminated, including the last line. */
  toString() {
    return `${this.#lines.join('\r\n')}\r\n`;
  }
}

function split(text, size) {
  const chars = Array.from(text);
  if (chars.length <= size) return [text];
  const chunks = [];
  for (let at = 0; at < chars.length; at += size) {
    chunks.push(chars.slice(at, at + size).join(''));
  }
  return chunks;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const gedcomDate = (date) =>
  `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
