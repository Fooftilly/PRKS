/**
 * PRKS stores annotations in the object shape of the first EmbedPDF release
 * it used: numeric `type`, `rect` as origin and size, `segmentRects`, numeric
 * `blendMode`, `custom.prksComment` and `created` as a Date. The server, the
 * sync rules and the adoption classifier read that shape. This module maps it
 * to and from the 3.x engine records, so the change of engine changes no
 * stored data. It holds no state and imports nothing from EmbedPDF.
 */

export type Box = { origin: { x: number; y: number }; size: { width: number; height: number } };
type Rect = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };
type Quad = { upperLeft: Point; upperRight: Point; lowerLeft: Point; lowerRight: Point };
type Ref = { kind: string; objectNumber?: number; baseIndex?: number; page?: { objectNumber?: number } };

/** The fields of a 3.x annotation record this module reads. */
export interface EngineRecord {
    ref: Ref;
    nm?: string | null;
    subtype: string;
    rect: Rect;
    contents?: string | null;
    subject?: string | null;
    author?: string | null;
    createdAt?: string | null;
    modifiedAt?: string | null;
    color?: string | null;
    opacity?: number | null;
    blendMode?: string | null;
    quadPoints?: readonly Quad[] | null;
    inkList?: readonly (readonly Point[])[] | null;
    vertices?: readonly Point[] | null;
    linePoints?: { start: Point; end: Point } | null;
    lineEndings?: { start: string; end: string } | null;
    strokeWidth?: number | null;
    icon?: string | null;
    reply?: { to: Ref; type: string } | null;
    invisible?: boolean;
    print?: boolean;
    noView?: boolean;
    toggleNoView?: boolean;
    noZoom?: boolean;
    noRotate?: boolean;
    hidden?: boolean;
    readOnly?: boolean;
    locked?: boolean;
    lockedContents?: boolean;
    target?: unknown;
}

/** PDF annotation subtype codes, the numbers PRKS stores as `type`. */
const SUBTYPE_CODE: Record<string, number> = {
    text: 1,
    link: 2,
    'free-text': 3,
    line: 4,
    square: 5,
    circle: 6,
    polygon: 7,
    polyline: 8,
    highlight: 9,
    underline: 10,
    squiggly: 11,
    strikeout: 12,
    stamp: 13,
    caret: 14,
    ink: 15,
    popup: 16,
    fileAttachment: 17,
    widget: 20,
    redact: 28,
};

export const HIGHLIGHT = 9;
export const UNDERLINE = 10;

/** Blend modes by the number PRKS stores. */
const BLEND = [
    'normal',
    'multiply',
    'screen',
    'overlay',
    'darken',
    'lighten',
    'color-dodge',
    'color-burn',
    'hard-light',
    'soft-light',
    'difference',
    'exclusion',
    'hue',
    'saturation',
    'color',
    'luminosity',
] as const;

/** Line endings by the number PRKS stores. */
const LINE_ENDING = [
    'none',
    'square',
    'circle',
    'diamond',
    'open-arrow',
    'closed-arrow',
    'butt',
    'r-open-arrow',
    'r-closed-arrow',
    'slash',
] as const;

/** A name from `names` for a stored number or a PDF name in any case and spelling. */
function named<T extends string>(names: readonly T[], value: unknown): T | undefined {
    if (typeof value === 'number') return names[value];
    if (typeof value !== 'string') return undefined;
    const key = value.replace(/[-_\s]/g, '').toLowerCase();
    return names.find((name) => name.replace(/-/g, '') === key);
}

function code(names: readonly string[], name: string | null | undefined, fallback: number): number {
    const index = name ? names.indexOf(name) : -1;
    return index >= 0 ? index : fallback;
}

export function subtypeCode(subtype: string): number {
    return SUBTYPE_CODE[subtype] ?? 0;
}

export function subtypeName(code: unknown): string | null {
    for (const [name, value] of Object.entries(SUBTYPE_CODE)) if (value === code) return name;
    return null;
}

function box(rect: Rect): Box {
    return { origin: { x: rect.x, y: rect.y }, size: { width: rect.width, height: rect.height } };
}

function quadBox(quad: Quad): Box {
    const xs = [quad.upperLeft.x, quad.upperRight.x, quad.lowerLeft.x, quad.lowerRight.x];
    const ys = [quad.upperLeft.y, quad.upperRight.y, quad.lowerLeft.y, quad.lowerRight.y];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { origin: { x, y }, size: { width: Math.max(...xs) - x, height: Math.max(...ys) - y } };
}

function boxQuad(b: Box): Quad {
    const { x, y } = b.origin;
    const r = x + b.size.width;
    const bottom = y + b.size.height;
    return {
        upperLeft: { x, y },
        upperRight: { x: r, y },
        lowerLeft: { x, y: bottom },
        lowerRight: { x: r, y: bottom },
    };
}

function isBox(value: unknown): value is Box {
    if (!value || typeof value !== 'object') return false;
    const b = value as Box;
    return (
        !!b.origin &&
        !!b.size &&
        [b.origin.x, b.origin.y, b.size.width, b.size.height].every((n) => typeof n === 'number' && Number.isFinite(n))
    );
}

/**
 * The PRKS id of an engine record. A record without a name gets one from its
 * object number, which stays the same for as long as the file does.
 */
export function annotationId(record: Pick<EngineRecord, 'nm' | 'ref'>): string {
    if (typeof record.nm === 'string' && record.nm.trim()) return record.nm;
    const ref = record.ref;
    const page = ref.page && typeof ref.page.objectNumber === 'number' ? ref.page.objectNumber : 'x';
    if (ref.kind === 'objectNumber' && typeof ref.objectNumber === 'number') {
        return `pdf-object-${page}-${ref.objectNumber}`;
    }
    return `pdf-index-${page}-${ref.baseIndex ?? 'x'}`;
}

/** The PDF annotation flags, in bit order, as PRKS stores them by name. */
const FLAGS = [
    'invisible',
    'hidden',
    'print',
    'noZoom',
    'noRotate',
    'noView',
    'readOnly',
    'locked',
    'toggleNoView',
    'lockedContents',
] as const;

function flags(record: EngineRecord): string[] {
    return FLAGS.filter((name) => !!record[name]);
}

/** The engine flag fields for a stored `flags` list; none when the object has no list. */
function flagFields(object: Record<string, unknown>): Record<string, boolean> {
    if (!Array.isArray(object.flags)) return {};
    const named = new Set(object.flags.map(String));
    return Object.fromEntries(FLAGS.map((name) => [name, named.has(name)]));
}

function date(value: string | null | undefined): Date | null {
    if (!value) return null;
    const parsed = new Date(/(?:[zZ]|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** What PRKS last wrote for an annotation: its stored object and the engine fields it asked for. */
export interface Written {
    stored: Record<string, unknown>;
    fields: Record<string, unknown>;
    /**
     * The meaning that a highlight had with each color and subject. The engine
     * records only those two, so an undo or a redo names the meaning by them.
     */
    meanings?: Readonly<Record<string, MeaningHeld>>;
}

interface MeaningHeld {
    readonly meaning: string | null;
    /** The subject that PRKS wrote, or null when the record has none or that of another program. */
    readonly subject: string | null;
}

export function meaningOf(object: Record<string, unknown>): string | null {
    const custom = object.custom as { prksMeaning?: unknown } | null | undefined;
    return custom && typeof custom === 'object' && typeof custom.prksMeaning === 'string' ? custom.prksMeaning : null;
}

/** The subject that PRKS wrote for the meaning. Another subject in the file is of another program or person. */
export function subjectOf(object: Record<string, unknown>): string | null {
    const custom = object.custom as { prksSubject?: unknown } | null | undefined;
    return custom && typeof custom === 'object' && typeof custom.prksSubject === 'string' ? custom.prksSubject : null;
}

const SUBJECTS_KEPT = 20;

/**
 * The other subjects that PRKS wrote for this highlight. The file is behind
 * the stored highlight for a time, so it can still hold one of them.
 */
function earlierSubjects(object: Record<string, unknown>): string[] {
    const custom = object.custom as { prksEarlierSubjects?: unknown } | null | undefined;
    const names = custom && typeof custom === 'object' ? custom.prksEarlierSubjects : null;
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
}

const lookKey = (color: unknown, subject: string | null | undefined) => `${hex(color) ?? ''}|${subject || ''}`;

function withMeaning(object: Record<string, unknown>, { meaning, subject }: MeaningHeld): Record<string, unknown> {
    const { prksMeaning: _meaning, prksSubject: _subject, prksEarlierSubjects: _earlier, ...rest } = (object.custom ?? {}) as Record<string, unknown>;
    const last = subjectOf(object);
    const earlier = [...new Set([...earlierSubjects(object), ...(last ? [last] : [])])].filter((name) => name !== subject).slice(-SUBJECTS_KEPT);
    const custom = {
        ...rest,
        ...(meaning ? { prksMeaning: meaning } : {}),
        ...(subject ? { prksSubject: subject } : {}),
        ...(earlier.length ? { prksEarlierSubjects: earlier } : {}),
    };
    return { ...object, custom: Object.keys(custom).length ? custom : null };
}

/**
 * A highlight after a change, with the subject its record gets: the name of
 * the meaning, so another PDF program shows it. A change of the meaning alone
 * is then a change for the engine too, and undo knows it. A subject that PRKS
 * did not write stays.
 */
export function subjectFor(
    record: EngineRecord,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    nameOf: (meaning: string | null) => string | null,
): { stored: Record<string, unknown>; subject: string | null } {
    const held = record.subject || null;
    const meaning = meaningOf(after);
    const ours = [before, after].flatMap((state) => [subjectOf(state), ...earlierSubjects(state)]);
    if (held && !ours.includes(held)) {
        const { prksSubject: _subject, prksEarlierSubjects: _earlier, ...custom } = (after.custom ?? {}) as Record<string, unknown>;
        return { stored: withMeaning({ ...after, custom }, { meaning, subject: null }), subject: held };
    }
    const subject = meaning === meaningOf(before) ? subjectOf(after) : nameOf(meaning);
    return { stored: withMeaning(after, { meaning, subject }), subject };
}

/** `written` with the meanings of these states, each with the subject of its record, the latest last. */
export function rememberMeanings(written: Written, ...states: [Record<string, unknown>, string | null | undefined][]): Written {
    const meanings: Record<string, MeaningHeld> = { ...written.meanings };
    for (const [state, subject] of states) {
        meanings[lookKey(hex(state.color) || state.strokeColor, subject)] = { meaning: meaningOf(state), subject: subjectOf(state) };
    }
    return { ...written, meanings };
}

/** What PRKS holds for a highlight that the reader just made. */
export function writtenNew(record: EngineRecord, pageIndex: number, meaning: string, idOf?: (ref: Ref) => string | null): Written {
    const stored = withMeaning(toPrks(record, pageIndex, null, idOf), { meaning, subject: record.subject || null });
    const { nm: _nm, ...fields } = toDraft(stored) ?? {};
    return rememberMeanings({ stored, fields }, [stored, record.subject]);
}

const NEAR = 0.01;

function nearQuads(a: unknown, b: unknown): boolean {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((quad: Quad, i) => {
        const other = b[i] as Quad;
        return (['upperLeft', 'upperRight', 'lowerLeft', 'lowerRight'] as const).every(
            (corner) =>
                Math.abs(quad[corner].x - other[corner].x) <= NEAR && Math.abs(quad[corner].y - other[corner].y) <= NEAR,
        );
    });
}

/** The engine fields PRKS writes, as the record holds them. */
export function heldFields(record: EngineRecord): Record<string, unknown> {
    return {
        subtype: record.subtype,
        quadPoints: record.quadPoints || null,
        contents: record.contents ?? '',
        subject: record.subject || null,
        color: (record.color || '').toLowerCase(),
        opacity: record.opacity ?? 1,
        blendMode: record.blendMode || 'normal',
        rect: record.rect,
        inkList: record.inkList || null,
        vertices: record.vertices || null,
        linePoints: record.linePoints || null,
        lineEndings: record.lineEndings || null,
        strokeWidth: record.strokeWidth ?? null,
        ...Object.fromEntries(FLAGS.map((name) => [name, !!record[name]])),
    };
}

/** Fields compared by value, numbers within NEAR. */
const STRUCTURED = new Set(['rect', 'inkList', 'vertices', 'linePoints', 'lineEndings', 'strokeWidth']);

function near(a: unknown, b: unknown): boolean {
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= NEAR;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => near(item, b[i]));
    if (a && b && typeof a === 'object' && typeof b === 'object') {
        const keys = Object.keys(a as object);
        return (
            keys.length === Object.keys(b as object).length &&
            keys.every((key) => near((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
        );
    }
    return a === b;
}

function same(key: string, a: unknown, b: unknown): boolean {
    if (key === 'quadPoints') return nearQuads(a, b);
    return STRUCTURED.has(key) ? near(a, b) : a === b;
}

/** Whether the record still holds what PRKS wrote. Markup never writes `rect`: the engine derives it from the quads. */
export function holdsWritten(record: EngineRecord, fields: Record<string, unknown>): boolean {
    const held = heldFields(record);
    return Object.keys(fields).every((key) => !(key in held) || same(key, held[key], fields[key]));
}

/**
 * The PRKS object for an engine record. Where PRKS wrote the annotation and
 * the engine holds what it wrote, the object is what PRKS wrote, so a value
 * the engine rounds or spells otherwise never shows as a change. `custom`
 * has no place in the engine record and comes from what PRKS wrote only; when
 * the engine moved on (an undo), its comment follows the engine contents and
 * its meaning the engine color.
 */
export function toPrks(
    record: EngineRecord,
    pageIndex: number,
    written?: Written | null,
    idOf: (ref: Ref) => string | null = () => null,
): Record<string, unknown> {
    const id = idOf(record.ref) || annotationId(record);
    const type = subtypeCode(record.subtype);
    const color = record.color ? record.color.toLowerCase() : null;
    const out: Record<string, unknown> = {
        pageIndex,
        id,
        type,
        rect: box(record.rect),
    };
    if (record.quadPoints && record.quadPoints.length) out.segmentRects = record.quadPoints.map(quadBox);
    if (record.inkList) out.inkList = record.inkList.map((points) => ({ points: points.map((p) => ({ x: p.x, y: p.y })) }));
    if (record.vertices) out.vertices = record.vertices.map((p) => ({ x: p.x, y: p.y }));
    if (record.linePoints) {
        const { start, end } = record.linePoints;
        out.linePoints = { start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y } };
    }
    if (record.lineEndings) {
        out.lineEndings = {
            start: code(LINE_ENDING, record.lineEndings.start, 0),
            end: code(LINE_ENDING, record.lineEndings.end, 0),
        };
    }
    if (color) {
        out.strokeColor = color;
        out.color = color;
    }
    if (typeof record.opacity === 'number') out.opacity = record.opacity;
    if (typeof record.strokeWidth === 'number') out.strokeWidth = record.strokeWidth;
    out.author = record.author ?? null;
    out.contents = record.contents ?? '';
    out.modified = date(record.modifiedAt);
    out.created = date(record.createdAt);
    out.flags = flags(record);
    out.custom = null;
    out.blendMode = code(BLEND, record.blendMode, 0);
    out.inReplyToId = record.reply && record.reply.type === 'reply' ? idOf(record.reply.to) : null;
    if (record.target) out.target = record.target;
    const custom = written && written.stored.custom;
    if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
        out.custom = 'prksComment' in custom ? { ...custom, prksComment: out.contents } : { ...custom };
    }
    const meaning = written?.meanings?.[lookKey(color, record.subject)];
    if (meaning) out.custom = withMeaning(out, meaning).custom;
    if (written && holdsWritten(record, written.fields)) {
        return { ...out, ...written.stored, id, pageIndex };
    }
    return out;
}

/** What an engine field stands for in the stored object. */
const STANDS_FOR: Readonly<Record<string, readonly string[]>> = {
    quadPoints: ['rect', 'segmentRects'],
    contents: ['contents', 'custom'],
    color: ['color', 'strokeColor', 'custom'],
    subject: ['custom'],
    opacity: ['opacity'],
    blendMode: ['blendMode'],
};

/**
 * The stored object to apply a patch to, and the engine fields it stands for.
 * The engine changes an annotation by itself when it joins, undoes or redoes,
 * so what it changed comes from the record.
 */
export function baseOf(record: EngineRecord, pageIndex: number, written: Written | null, idOf?: (ref: Ref) => string | null): Written {
    const now = toPrks(record, pageIndex, written, idOf);
    const fields: Record<string, unknown> = { ...written?.fields, ...(record.quadPoints ? { quadPoints: record.quadPoints } : {}) };
    if (!written) return { stored: now, fields };
    const held = heldFields(record);
    let stored = written.stored;
    for (const [field, keys] of Object.entries(STANDS_FOR)) {
        if (!(field in written.fields) || (field === 'quadPoints' && !record.quadPoints) || same(field, held[field], written.fields[field])) continue;
        fields[field] = held[field];
        stored = { ...stored, ...Object.fromEntries(keys.map((key) => [key, now[key]])) };
    }
    return { stored, fields };
}

/** Stored objects hold the blend mode as the v2 number or as the PDF name. */
function blendOf(value: unknown): (typeof BLEND)[number] | undefined {
    return named(BLEND, value);
}

function hex(value: unknown): string | undefined {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
}

const MARKUP = new Set(['highlight', 'underline', 'strikeout', 'squiggly']);
const BOXED = new Set(['square', 'circle', 'text', 'free-text', 'caret']);
const VERTEX = new Set(['polygon', 'polyline']);

function points(value: unknown): Point[] {
    if (!Array.isArray(value)) return [];
    return value.filter((p): p is Point => !!p && Number.isFinite(p.x) && Number.isFinite(p.y)).map((p) => ({ x: p.x, y: p.y }));
}

/** Ink strokes as PRKS stores them: `{ points }` objects or bare point arrays. */
function strokes(value: unknown): Point[][] {
    if (!Array.isArray(value)) return [];
    return value
        .map((stroke) => points(Array.isArray(stroke) ? stroke : stroke && (stroke as { points?: unknown }).points))
        .filter((stroke) => stroke.length);
}

/** The engine geometry fields for a kind, from a PRKS object or patch; absent fields stay absent. */
function geometry(subtype: string, object: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (BOXED.has(subtype) && isBox(object.rect)) {
        const r = object.rect;
        out.rect = { x: r.origin.x, y: r.origin.y, width: r.size.width, height: r.size.height };
    }
    if (subtype === 'ink' && 'inkList' in object) out.inkList = strokes(object.inkList);
    if (VERTEX.has(subtype) && 'vertices' in object) out.vertices = points(object.vertices);
    if (subtype === 'line') {
        const ends = object.linePoints as { start?: unknown; end?: unknown } | null | undefined;
        const [start] = points(ends ? [ends.start] : []);
        const [end] = points(ends ? [ends.end] : []);
        if (start && end) out.linePoints = { start, end };
        const endings = object.lineEndings as { start?: unknown; end?: unknown } | null | undefined;
        if (endings && typeof endings === 'object') {
            out.lineEndings = { start: named(LINE_ENDING, endings.start) ?? 'none', end: named(LINE_ENDING, endings.end) ?? 'none' };
        }
    }
    if (!MARKUP.has(subtype) && typeof object.strokeWidth === 'number') out.strokeWidth = object.strokeWidth;
    return out;
}

/** The comment the reader shows, so an exported copy carries it in /Contents. */
function commentOf(object: Record<string, unknown>): string | null {
    const custom = object.custom as { prksComment?: unknown } | null | undefined;
    if (custom && typeof custom === 'object' && typeof custom.prksComment === 'string') return custom.prksComment;
    return typeof object.contents === 'string' ? object.contents : null;
}

/** The engine fields for a PRKS object; null for a kind PRKS cannot write. */
export function toDraft(object: Record<string, unknown>): Record<string, unknown> | null {
    const subtype = subtypeName(object.type);
    if (!subtype) return null;
    const segments = Array.isArray(object.segmentRects) ? object.segmentRects.filter(isBox) : [];
    const rect = isBox(object.rect) ? object.rect : segments[0];
    const draft: Record<string, unknown> = {
        subtype,
        nm: String(object.id),
        contents: commentOf(object) ?? '',
    };
    if (MARKUP.has(subtype)) {
        if (!rect) return null;
        draft.quadPoints = (segments.length ? segments : [rect]).map(boxQuad);
    } else if (BOXED.has(subtype) || subtype === 'ink' || VERTEX.has(subtype) || subtype === 'line') {
        Object.assign(draft, geometry(subtype, object));
        if (BOXED.has(subtype) && !draft.rect) return null;
        if (subtype === 'line' && !draft.linePoints) return null;
        if (subtype === 'ink' && !(draft.inkList as Point[][] | undefined)?.length) return null;
        if (VERTEX.has(subtype) && ((draft.vertices as Point[] | undefined)?.length ?? 0) < 2) return null;
    } else {
        return null;
    }
    const subject = subjectOf(object);
    if (subject) draft.subject = subject;
    const color = hex(object.color) || hex(object.strokeColor);
    if (color) draft.color = color;
    if (typeof object.opacity === 'number') draft.opacity = object.opacity;
    const blend = blendOf(object.blendMode) ?? (MARKUP.has(subtype) ? 'normal' : undefined);
    if (blend) draft.blendMode = blend;
    Object.assign(draft, flagFields(object));
    return draft;
}

function isoDate(value: unknown): string | undefined {
    const parsed = value instanceof Date ? value : typeof value === 'string' ? date(value) : null;
    return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : undefined;
}

function bounds(quads: readonly Quad[]): Rect {
    const boxes = quads.map(quadBox);
    const x = Math.min(...boxes.map((b) => b.origin.x));
    const y = Math.min(...boxes.map((b) => b.origin.y));
    const right = Math.max(...boxes.map((b) => b.origin.x + b.size.width));
    const bottom = Math.max(...boxes.map((b) => b.origin.y + b.size.height));
    return { x, y, width: right - x, height: bottom - y };
}

/**
 * The bundle record that loads a stored PRKS object, as `annotation.import`
 * takes it: the draft fields plus the stored author and dates, which an
 * import restores and a create would stamp.
 */
export function importRecord(object: Record<string, unknown>, draft: Record<string, unknown>, page: unknown): Record<string, unknown> {
    const quads = draft.quadPoints as Quad[] | undefined;
    const record: Record<string, unknown> = {
        ...draft,
        ref: { kind: 'baseIndex', page, baseIndex: 0 },
        page,
    };
    if (!record.rect && quads && quads.length) record.rect = bounds(quads);
    // A restoring import reads each field; null, not a missing key, says the annotation has none.
    record.author = typeof object.author === 'string' && object.author ? object.author : null;
    record.createdAt = isoDate(object.created) ?? null;
    record.modifiedAt = isoDate(object.modified) ?? null;
    return record;
}

/** The engine patch for a PRKS update, without the fields the record already holds. */
export function toPatch(patch: Record<string, unknown>, record?: EngineRecord | null): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if ('contents' in patch || 'custom' in patch) {
        const comment = commentOf(patch);
        if (comment != null || 'contents' in patch) out.contents = comment ?? '';
    }
    const color = hex(patch.color) || hex(patch.strokeColor);
    if (color) out.color = color;
    if (typeof patch.opacity === 'number') out.opacity = patch.opacity;
    const blend = blendOf(patch.blendMode);
    if (blend) out.blendMode = blend;
    const segments = Array.isArray(patch.segmentRects) ? patch.segmentRects.filter(isBox) : [];
    if (segments.length) out.quadPoints = segments.map(boxQuad);
    Object.assign(out, flagFields(patch));
    if (!record) return out;
    if (!segments.length && MARKUP.has(record.subtype) && isBox(patch.rect)) out.quadPoints = [boxQuad(patch.rect)];
    Object.assign(out, geometry(record.subtype, patch));
    const held = heldFields(record);
    for (const key of Object.keys(out)) if (same(key, out[key], held[key])) delete out[key];
    return out;
}

/** The stored PRKS object after `patch`, the way a merge of fields applies it. */
export function mergePrks(stored: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...stored };
    for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete out[key];
        else out[key] = value;
    }
    return out;
}
