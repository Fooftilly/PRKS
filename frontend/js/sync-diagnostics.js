/* Settings -> Diagnostics: the durable queue, for every operation family.
 *
 * This exists because the disposable cache and the durable queue have separate
 * lifecycles. Clearing the cache can leave a conflict whose Work page is no
 * longer available at all, and a change the user cannot reach is a change they
 * cannot decide about -- so every unsynchronized operation is listed and
 * resolvable here, with no navigation to the entity required.
 */
(function (root) {
    'use strict';

    const PREVIEW_CHARS = 120;

    function bounded(text) {
        const value = String(text == null ? '' : text);
        if (value.length <= PREVIEW_CHARS) return value;
        const points = Array.from(value.slice(0, PREVIEW_CHARS * 2));
        return points.slice(0, PREVIEW_CHARS).join('') + '…';
    }

    /** The value a family's payload carries, for preview and sizing. */
    function payloadValue(op) {
        if (op.operation === 'SET_WORK_METADATA_FIELD' || op.operation === 'SET_NOTE_FIELD') return op.payload.value;
        if (op.operation === 'SET_WORK_SOURCE') return op.payload.source && op.payload.source.url;
        if (op.operation === 'SET_WORK_RESEARCH_NOTE' || op.operation === 'SET_WORK_PRIVATE_NOTE') {
            return op.payload && op.payload.text;
        }
        if (op.operation === 'SET_WORK_PERSON_ROLE_CREDIT') return op.payload.credit_name;
        return null;
    }

    function sizeNote(op) {
        if (payloadValue(op) == null) return '';
        const value = String(payloadValue(op));
        if (value.length <= PREVIEW_CHARS) return '';
        const bytes = typeof root.prksWorkFieldUtf8Bytes === 'function'
            ? root.prksWorkFieldUtf8Bytes(value) : value.length;
        return ' · ' + root.prksI18n.t('sync.sizeKb', { size: Math.ceil(bytes / 1024) });
    }

    function status(op) {
        const t = root.prksI18n.t;
        if (op.status === 'conflict') return t('sync.status.conflict');
        if (op.status === 'syncing') return t('sync.status.syncing');
        return unsentStatus([op]);
    }

    /** Why changes that wait on this device were not sent yet. */
    function unsentStatus(ops) {
        const t = root.prksI18n.t;
        const online = root.prksOfflineRuntimeState() === 'online';
        const scope = root.prksBrowserScope;
        // The queue notes a missing session as an error of the change it held.
        if (online && scope && typeof scope.signedOut === 'function' && scope.signedOut()) return t('sync.status.signedOut');
        if (ops.some(op => op.last_error)) return t('sync.status.failed');
        return online ? t('sync.status.waiting') : t('sync.status.offline');
    }
    root.prksUnsentStatus = unsentStatus;

    const DELETION_KEYS = {
        folder: ['sync.op.deleteFolder', 'sync.op.deleteFolderUnnamed'],
        position: ['sync.op.deletePosition', 'sync.op.deletePositionUnnamed'],
        note: ['sync.op.deleteNote', 'sync.op.deleteNoteUnnamed'],
        passage: ['sync.op.deletePassage', 'sync.op.deletePassageUnnamed'],
        argument: ['sync.op.deleteArgument', 'sync.op.deleteArgumentUnnamed'],
        concept: ['sync.op.deleteConcept', 'sync.op.deleteConceptUnnamed'],
        playlist: ['sync.op.deletePlaylist', 'sync.op.deletePlaylistUnnamed'],
        tag: ['sync.op.deleteTag', 'sync.op.deleteTagUnnamed'],
        person: ['sync.op.deletePerson', 'sync.op.deletePersonUnnamed'],
        group: ['sync.op.deleteGroup', 'sync.op.deleteGroupUnnamed'],
        project: ['sync.op.deleteProject', 'sync.op.deleteProjectUnnamed'],
        question: ['sync.op.deleteProjectQuestion', 'sync.op.deleteProjectQuestionUnnamed'],
        link: ['sync.op.deleteProjectLink', 'sync.op.deleteProjectLinkUnnamed'],
    };

    /** What the user actually changed, in their words rather than the protocol's. */
    function deletion(op, kind) {
        const label = op.local_context && op.local_context.label;
        const keys = DELETION_KEYS[kind];
        return label ? root.prksI18n.t(keys[0], { name: bounded(label) }) : root.prksI18n.t(keys[1]);
    }

    function fieldValue(label, value) {
        return root.prksI18n.t('sync.op.fieldValue', { field: label, value: bounded(value) });
    }

    function roleText(role) {
        return typeof root.prksRoleLabel === 'function' ? root.prksRoleLabel(role) : role;
    }

    const PROJECT_FIELD_KEYS = Object.freeze({
        project: Object.freeze({ title: 'projects.detail.title', purpose: 'projects.detail.purpose',
            description: 'projects.detail.description', scope: 'projects.detail.scope',
            state: 'projects.detail.state', color: 'fieldLabel.look.color', symbol: 'fieldLabel.look.symbol' }),
        'project-question': Object.freeze({ statement: 'projects.question.statement',
            notes: 'projects.question.notes', state: 'projects.question.state',
            resolution: 'projects.question.resolution', kind: 'projects.question.kind' }),
        'project-link': Object.freeze({ role: 'projects.link.role', locator: 'projects.link.locator',
            note: 'projects.link.note' }),
    });

    /* The fields of a Research Project record, by name, in the reader's language. */
    function projectFieldNames(op, names) {
        const keys = PROJECT_FIELD_KEYS[op.entity_type] || {};
        return (Array.isArray(names) ? names : []).map(name => (keys[name] ? root.prksI18n.t(keys[name]) : name))
            .join(', ');
    }

    function describeProjectOperation(op) {
        const t = root.prksI18n.t;
        const payload = op.payload || {};
        const edited = () => ({ fields: projectFieldNames(op, Object.keys(payload.fields || {})) });
        switch (op.operation) {
            case 'CREATE_PROJECT': return t('sync.op.createProject', { name: bounded(payload.title) });
            case 'SET_PROJECT_FIELDS': return t('sync.op.editProject', edited());
            case 'DELETE_PROJECT': return deletion(op, 'project');
            case 'CREATE_PROJECT_QUESTION':
                return t(payload.kind === 'open_problem' ? 'sync.op.createOpenProblem' : 'sync.op.createProjectQuestion',
                    { name: bounded(payload.statement) });
            case 'SET_PROJECT_QUESTION_FIELDS': return t('sync.op.editProjectQuestion', edited());
            case 'MOVE_PROJECT_QUESTION': return t('sync.op.moveProjectQuestion');
            case 'DELETE_PROJECT_QUESTION': return deletion(op, 'question');
            case 'CREATE_PROJECT_LINK': {
                const label = op.local_context && op.local_context.label;
                return label ? t('sync.op.createProjectLink', { name: bounded(label) })
                    : t('sync.op.createProjectLinkUnnamed');
            }
            case 'SET_PROJECT_LINK_FIELDS': return t('sync.op.editProjectLink', edited());
            case 'DELETE_PROJECT_LINK': return deletion(op, 'link');
            case 'MOVE_PROJECT_LINK': {
                const label = op.local_context && op.local_context.label;
                return label ? t('sync.op.moveProjectLink', { name: bounded(label) })
                    : t('sync.op.moveProjectLinkUnnamed');
            }
            default: return op.operation;
        }
    }

    function isProjectOperation(op) {
        return typeof root.prksIsProjectOperation === 'function' && root.prksIsProjectOperation(op);
    }

    function describe(op) {
        const t = root.prksI18n.t;
        if (isProjectOperation(op)) return describeProjectOperation(op);
        const context = op.local_context || {};
        const length = (list) => (Array.isArray(list) ? list.length : 0);
        if (op.operation === 'MARK_WORK_OPENED') {
            const title = context.recent_item && context.recent_item.title;
            return title ? t('sync.op.opened', { title }) : t('sync.op.openedUnnamed');
        }
        if (op.operation === 'SET_WORK_METADATA_FIELD') {
            const labels = root.PRKS_SYNCED_WORK_FIELD_LABELS || {};
            const field = op.payload.field;
            // Bounded: an Abstract may be a megabyte, and Diagnostics is a
            // status list, not a place to render -- or log -- a whole value.
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'SET_WORK_SOURCE') return fieldValue(t('sync.field.videoSource'), payloadValue(op));
        if (op.operation === 'SET_WORK_RESEARCH_NOTE') return fieldValue(t('sync.field.researchNotes'), payloadValue(op));
        if (op.operation === 'SET_WORK_PRIVATE_NOTE') return fieldValue(t('sync.field.reminders'), payloadValue(op));
        if (root.PRKS_WORK_ROLE_OPERATION_TYPES &&
            root.PRKS_WORK_ROLE_OPERATION_TYPES.indexOf(op.operation) !== -1) {
            const who = (context.person && context.person.canonical_name) || op.payload.person_id;
            const role = roleText(op.payload.role_type);
            if (op.operation === 'REMOVE_WORK_PERSON_ROLE') return t('sync.op.unlink', { who, role });
            if (op.operation === 'SET_WORK_PERSON_ROLE_CREDIT') {
                return t('sync.op.credit', { who, role, name: bounded(op.payload.credit_name) });
            }
            return t('sync.op.link', { who, role });
        }
        if (root.PRKS_PDF_ANNOTATION_OPERATION_TYPES &&
            root.PRKS_PDF_ANNOTATION_OPERATION_TYPES.indexOf(op.operation) !== -1) {
            const id = op.payload.annotation_id || '?';
            if (op.operation === 'DELETE_PDF_ANNOTATION') return t('sync.op.deleteAnnotation', { id });
            if (op.operation === 'CREATE_PDF_ANNOTATION') return t('sync.op.createAnnotation', { id });
            return t('sync.op.editAnnotation', { id });
        }
        if (op.operation === 'SET_PERSON_METADATA_FIELD') {
            const labels = root.PRKS_PERSON_FIELD_LABELS || {};
            const field = op.payload.field;
            // Bounded: a Biography has no length limit, and Diagnostics is a
            // status list, not a place to render -- or log -- a whole value.
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'CREATE_PERSON') {
            const who = [op.payload.first_name, op.payload.last_name].filter(Boolean).join(' ') ||
                op.entity_id;
            return t('sync.op.createPerson', { who });
        }
        if (op.operation === 'CREATE_FOLDER') return t('sync.op.createFolder', { name: bounded(op.payload.title) });
        if (op.operation === 'SET_FOLDER_FIELD') {
            const labels = root.PRKS_FOLDER_FIELD_LABELS || {};
            const field = op.payload.field;
            if (field === 'parent_id') {
                return op.payload.value
                    ? t('sync.op.moveFolderInto', { id: op.payload.value }) : t('sync.op.moveFolderTop');
            }
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'DELETE_FOLDER') return deletion(op, 'folder');
        if (op.operation === 'SET_WORK_FOLDER') {
            const where = (context.folder && context.folder.title) || op.payload.folder_id;
            return op.payload.folder_id ? t('sync.op.fileIn', { where }) : t('sync.op.removeFromFolder');
        }
        if (op.operation === 'CREATE_POSITION') return t('sync.op.createPosition', { name: bounded(op.payload.name) });
        if (op.operation === 'SET_POSITION_FIELD') {
            const labels = root.PRKS_POSITION_FIELD_LABELS || {};
            const field = op.payload.field;
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'DELETE_POSITION') return deletion(op, 'position');
        if (op.operation === 'CREATE_NOTE') {
            return op.payload.title ? t('sync.op.createNote', { name: bounded(op.payload.title) }) : t('sync.op.createNoteUnnamed');
        }
        if (op.operation === 'SET_NOTE_FIELD') return fieldValue(reviewLabel(op), op.payload.value);
        if (op.operation === 'DELETE_NOTE') return deletion(op, 'note');
        if (op.operation === 'CREATE_PASSAGE') return t('sync.op.createPassage', { quote: bounded(op.payload.quote) });
        if (op.operation === 'SET_PASSAGE_FIELDS') {
            return fieldValue(t('sync.op.passageTitle'), op.payload.fields && op.payload.fields.title);
        }
        if (op.operation === 'DELETE_PASSAGE') return deletion(op, 'passage');
        if (op.operation === 'CREATE_ARGUMENT') {
            const params = {
                name: bounded(op.payload.name),
                sources: t('sync.count.sources', { count: length(op.payload.sources) }),
                targets: t('sync.count.targets', { count: length(op.payload.targets) }),
            };
            return op.payload.kind === 'stance' ? t('sync.op.createStance', params) : t('sync.op.createArgument', params);
        }
        if (op.operation === 'SET_ARGUMENT_FIELD') {
            const labels = root.PRKS_ARGUMENT_FIELD_LABELS || {};
            const field = op.payload.field;
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'SET_ARGUMENT_SOURCES') {
            return t('sync.op.replaceSources', { count: length(op.payload.sources) });
        }
        if (op.operation === 'SET_ARGUMENT_TARGETS') {
            return t('sync.op.replaceTargets', { count: length(op.payload.targets) });
        }
        if (op.operation === 'DELETE_ARGUMENT') return deletion(op, 'argument');
        if (op.operation === 'CREATE_CONCEPT') return t('sync.op.createConcept', { name: bounded(op.payload.name) });
        if (op.operation === 'SET_CONCEPT_FIELD') {
            const labels = root.PRKS_CONCEPT_FIELD_LABELS || {};
            const field = op.payload.field;
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'SET_CONCEPT_IDENTITY') {
            /* Named together, because they ARE one decision -- a rename writes
             * an alias, so reporting them apart would describe two changes the
             * user never made separately. */
            return t('sync.op.conceptIdentity', { name: bounded(op.payload.name), count: length(op.payload.aliases) });
        }
        if (op.operation === 'SET_CONCEPT_PARENTS') {
            const count = length(op.payload.parent_ids);
            return count ? t('sync.op.conceptParents', { count }) : t('sync.op.conceptTop');
        }
        if (op.operation === 'DELETE_CONCEPT') return deletion(op, 'concept');
        if (op.operation === 'CREATE_PLAYLIST') return t('sync.op.createPlaylist', { name: bounded(op.payload.title) });
        if (op.operation === 'SET_PLAYLIST_FIELD') {
            const labels = root.PRKS_PLAYLIST_FIELD_LABELS || {};
            const field = op.payload.field;
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'REORDER_PLAYLIST_ITEMS') {
            /* The COUNT, not the ids: an order is one decision, and listing
             * thirty video ids says nothing a user can act on. */
            return t('sync.op.reorderPlaylist', { count: length(op.payload.work_ids) });
        }
        if (op.operation === 'DELETE_PLAYLIST') return deletion(op, 'playlist');
        if (op.operation === 'SET_WORK_PLAYLIST') {
            const where = (context.playlist && context.playlist.title) || op.payload.playlist_id;
            return op.payload.playlist_id ? t('sync.op.addToPlaylist', { where }) : t('sync.op.removeFromPlaylist');
        }
        if (op.operation === 'CREATE_TAG') return t('sync.op.createTag', { name: bounded(op.payload.name) });
        if (op.operation === 'SET_TAG_FIELD') {
            return op.payload.field === 'name'
                ? t('sync.op.renameTag', { name: bounded(op.payload.value) }) : t('sync.op.colorTag');
        }
        if (op.operation === 'DELETE_TAG') return deletion(op, 'tag');
        if (op.operation === 'MERGE_TAG') return t('sync.op.mergeTag', { id: bounded(op.payload.target_tag_id) });
        if (op.operation === 'CREATE_WORK') {
            return t('sync.op.createWork', { name: bounded(op.payload.title || t('common.untitled')) });
        }
        if (op.operation === 'DELETE_WORK') return t('sync.op.deleteWork');
        if (op.operation === 'DELETE_PERSON') return deletion(op, 'person');
        if (op.operation === 'CREATE_PERSON_GROUP') return t('sync.op.createGroup', { name: bounded(op.payload.name) });
        if (op.operation === 'SET_PERSON_GROUP_FIELD') {
            const labels = root.PRKS_PERSON_GROUP_FIELD_LABELS || {};
            const field = op.payload.field;
            if (field === 'parent_id') {
                return op.payload.value
                    ? t('sync.op.moveGroupInto', { id: op.payload.value }) : t('sync.op.moveGroupTop');
            }
            return fieldValue(labels[field] || field, op.payload.value);
        }
        if (op.operation === 'ADD_PERSON_GROUP_MEMBER' ||
            op.operation === 'REMOVE_PERSON_GROUP_MEMBER') {
            const who = (context.person && context.person.canonical_name) ||
                op.payload.person_id;
            return op.operation === 'ADD_PERSON_GROUP_MEMBER'
                ? t('sync.op.addToGroup', { who }) : t('sync.op.removeFromGroup', { who });
        }
        if (op.operation === 'DELETE_PERSON_GROUP') return deletion(op, 'group');
        if (op.operation === 'ADD_WORK_TAG' || op.operation === 'REMOVE_WORK_TAG' ||
            op.operation === 'ADD_FOLDER_TAG' || op.operation === 'REMOVE_FOLDER_TAG') {
            const tag = (context.tag && context.tag.name) || t('sync.op.tagFallback');
            return op.operation === 'ADD_WORK_TAG' || op.operation === 'ADD_FOLDER_TAG'
                ? t('sync.op.addTag', { tag }) : t('sync.op.removeTag', { tag });
        }
        /* Never a guess. Describing an unknown family as a Tag edit is how a
         * source operation came to be labelled "Remove Tag" -- and to
         * invalidate the Tag options cache when it was discarded. */
        return op.operation;
    }

    /* Terminal refusals a durable result can carry, in the user's words. The
     * durable row holds a CODE -- a closed vocabulary the store validates --
     * and this is the one place it becomes a sentence. */
    const NAMED_REFUSALS = Object.freeze({
        NAME_TAKEN: 'sync.refusal.nameTaken',
        TAG_MERGED: 'sync.refusal.tagMerged',
        WORK_MERGED: 'sync.refusal.workMerged',
        PERSON_MERGED: 'sync.refusal.personMerged',
        TITLE_TAKEN: 'sync.refusal.titleTaken',
        FOLDER_NOT_FOUND: 'sync.refusal.folderNotFound',
        FOLDER_NOT_EMPTY: 'sync.refusal.folderNotEmpty',
        FOLDER_HAS_SUBFOLDERS: 'sync.refusal.folderHasSubfolders',
        TAG_DELETED: 'sync.refusal.tagDeleted',
        PARENT_NOT_FOUND: 'sync.refusal.parentNotFound',
        PARENT_CYCLE: 'sync.refusal.parentCycle',
        PERSON_NOT_FOUND: 'sync.refusal.personNotFound',
        PERSON_HAS_LINKS: 'sync.refusal.personHasLinks',
        PLAYLIST_NOT_FOUND: 'sync.refusal.playlistNotFound',
        POSITION_IN_USE: 'sync.refusal.positionInUse',
        WORK_NOT_FOUND: 'sync.refusal.workNotFound',
        POSITION_NOT_FOUND: 'sync.refusal.positionNotFound',
        TARGET_NOT_FOUND: 'sync.refusal.targetNotFound',
        INVALID_VERDICT: 'sync.refusal.invalidVerdict',
        ARGUMENT_CYCLE: 'sync.refusal.argumentCycle',
        ARGUMENT_IN_USE: 'sync.refusal.argumentInUse',
        ARGUMENT_TARGETED: 'sync.refusal.argumentTargeted',
        ARGUMENT_SOURCE_VERSION_REQUIRED: 'sync.refusal.argumentSourceVersionRequired',
        ARGUMENT_SOURCE_VERSION_NOT_FOUND: 'sync.refusal.argumentSourceVersionNotFound',
        ARGUMENT_SOURCE_VERSION_MISMATCH: 'sync.refusal.argumentSourceVersionMismatch',
        ARGUMENT_SOURCE_PASSAGE_NOT_FOUND: 'sync.refusal.argumentSourcePassageNotFound',
        CONCEPT_EXISTS: 'sync.refusal.conceptExists',
        AMBIGUOUS_CONCEPT: 'sync.refusal.ambiguousConcept',
        ALIAS_CONFLICT: 'sync.refusal.aliasConflict',
        CONCEPT_CYCLE: 'sync.refusal.conceptCycle',
        CONCEPT_IN_USE: 'sync.refusal.conceptInUse',
        ROLE_NOT_PRESENT: 'sync.refusal.roleNotPresent',
        UNSUPPORTED_SOURCE_TRANSITION: 'sync.refusal.sourceNotVideo',
        INVALID_SOURCE_STATE: 'sync.refusal.sourceUnreadable',
        WRONG_OPERATION_FOR_SOURCE: 'sync.refusal.fieldNotForSource',
        UNSATISFIED_DEPENDENCY: 'sync.refusal.dependencyFailed',
        ENTITY_NOT_FOUND: 'sync.refusal.entityNotFound',
        INVALID_ENVELOPE: 'sync.refusal.invalidEnvelope',
    });

    const PROJECT_REFUSALS = Object.freeze({
        ENTITY_NOT_FOUND: 'sync.refusal.project.gone',
        PROJECT_NOT_FOUND: 'sync.refusal.project.projectNotFound',
        QUESTION_NOT_FOUND: 'sync.refusal.project.questionNotFound',
        PARENT_NOT_FOUND: 'sync.refusal.project.parentNotFound',
        PARENT_CYCLE: 'sync.refusal.project.parentCycle',
        NOT_A_CORRECTION: 'sync.refusal.project.notACorrection',
        TARGET_NOT_FOUND: 'sync.refusal.project.targetNotFound',
        DUPLICATE_LINK: 'sync.refusal.project.duplicateLink',
        ORDER_CHANGED: 'sync.refusal.project.orderChanged',
        TOO_MANY_QUESTIONS: 'sync.refusal.project.tooManyQuestions',
        TOO_MANY_LINKS: 'sync.refusal.project.tooManyLinks',
        FUTURE_REVISION: 'sync.refusal.project.changed',
    });

    /* A code shared by families needs each family's words. */
    const FAMILY_REFUSALS = Object.freeze({
        concept: Object.freeze({ PARENT_NOT_FOUND: 'sync.refusal.concept.parentNotFound' }),
        folder: Object.freeze({
            PARENT_NOT_FOUND: 'sync.refusal.folder.parentNotFound',
            PARENT_CYCLE: 'sync.refusal.folder.parentCycle',
        }),
        passage: Object.freeze({
            SOURCE_CHANGED: 'sync.refusal.passage.sourceChanged',
            SOURCE_NOT_FOUND: 'sync.refusal.passage.sourceNotFound',
            SOURCE_UNAVAILABLE: 'sync.refusal.passage.sourceUnavailable',
            SOURCE_UNREADABLE: 'sync.refusal.passage.sourceUnreadable',
            CORRECTED_PASSAGE_NOT_FOUND: 'sync.refusal.passage.correctedNotFound',
            ANNOTATION_NOT_FOUND: 'sync.refusal.passage.annotationNotFound',
            TOO_MANY_PASSAGES: 'sync.refusal.passage.tooMany',
            PAGE_OUT_OF_RANGE: 'sync.refusal.passage.pageOutOfRange',
            REVISION_CONFLICT: 'sync.refusal.passage.titleChanged',
            FUTURE_REVISION: 'sync.refusal.passage.titleChanged',
        }),
        project: PROJECT_REFUSALS,
        'project-question': PROJECT_REFUSALS,
        'project-link': PROJECT_REFUSALS,
    });

    function conflictDetail(op) {
        const t = root.prksI18n.t;
        const result = op.server_result || {};
        /* Named, not left blank. This operation never reached the server at
         * all, so there is no "server currently has" to report -- and a bare
         * "Needs a decision" with no reason is exactly the stranded state the
         * dependency walk exists to prevent the user from being left in. */
        if (result.code === 'DEPENDENCY_FAILED') {
            return ' ' + t('sync.refusal.dependencyFailed');
        }
        /* Named per code. A group refused because its name is taken and one
         * refused because its parent would make a cycle are different problems
         * with different fixes, and "Needs a decision" is neither of them. */
        if (isProjectOperation(op) && result.code === 'REVISION_CONFLICT') {
            return ' ' + t('sync.refusal.project.fieldsChanged', { fields: projectFieldNames(op, String(result.changed_fields || '').split(',').filter(Boolean)) });
        }
        const family = FAMILY_REFUSALS[op.entity_type];
        if (family && family[result.code]) return ' ' + t(family[result.code]);
        if (NAMED_REFUSALS[result.code]) return ' ' + t(NAMED_REFUSALS[result.code]);
        /* An order carries no "current value" to report -- a long playlist's
         * ids would not fit the durable result -- so it says what actually
         * happened instead of leaving a bare "Needs a decision". */
        if (op.operation === 'REORDER_PLAYLIST_ITEMS' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' ' + t('sync.refusal.playlistReordered');
        }
        /* The hierarchy carries no "current value" either -- a deep one's ids
         * would not fit the durable result -- so it says what happened. */
        if (op.operation === 'SET_CONCEPT_PARENTS' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' ' + t('sync.refusal.conceptReparented');
        }
        /* The current value is the id of a Folder or Playlist, which says
         * nothing to the user. */
        if ((op.operation === 'SET_WORK_FOLDER' || op.operation === 'SET_WORK_PLAYLIST') &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' ' + t(op.operation === 'SET_WORK_FOLDER'
                ? 'sync.refusal.workFolderChanged' : 'sync.refusal.workPlaylistChanged');
        }
        if (op.operation === 'SET_ARGUMENT_SOURCES' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' ' + t('sync.refusal.sourcesChanged', { revision: String(result.current_revision) });
        }
        if (op.operation === 'SET_ARGUMENT_TARGETS' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' ' + t('sync.refusal.targetsChanged', { revision: String(result.current_revision) });
        }
        const noteText = op.operation === 'SET_NOTE_FIELD' && op.payload.field === 'text';
        if ((op.operation === 'SET_WORK_RESEARCH_NOTE' || op.operation === 'SET_WORK_PRIVATE_NOTE' || noteText) &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            const key = op.operation === 'SET_WORK_RESEARCH_NOTE' ? 'sync.refusal.researchNotesChanged'
                : noteText ? 'sync.refusal.noteTextChanged'
                : 'sync.refusal.remindersChanged';
            return ' ' + t(key, {
                revision: String(result.current_revision),
                bytes: String(result.current_bytes),
            });
        }
        if (typeof result.current_state === 'boolean' &&
            typeof result.current_value !== 'string') {
            return result.current_state
                ? ' ' + t('sync.refusal.relationshipPresent')
                : ' ' + t('sync.refusal.relationshipAbsent');
        }
        if (typeof result.current_preview === 'string') {
            return ' ' + t('sync.refusal.serverPreview', {
                value: bounded(result.current_preview),
                size: Math.ceil((result.current_bytes || 0) / 1024),
            });
        }
        if (typeof result.current_value === 'string') {
            return ' ' + t('sync.refusal.serverValue', { value: bounded(result.current_value) });
        }
        return result.code ? ' ' + t('sync.refusal.other', { code: result.code }) : '';
    }

    /**
     * The page's account was signed out or replaced (#629): nothing of the
     * old account's queue is shown or handed out from then on, also by a
     * read or a row from before. What is stored stays for that account.
     */
    function scopeRetired() {
        const scope = root.prksBrowserScope;
        try {
            return !!(scope && typeof scope.isRetired === 'function' && scope.isRetired());
        } catch (_) {
            return true;
        }
    }

    let watchingScope = false;
    function clearOnRetire() {
        const scope = root.prksBrowserScope;
        if (watchingScope || !scope || typeof scope.subscribe !== 'function') return;
        watchingScope = true;
        scope.subscribe(event => {
            if (!event || event.type !== 'retired') return;
            for (const section of document.querySelectorAll('[data-sync-diagnostics]')) section.replaceChildren();
            forgetCopies([]);
        });
    }

    /** The text a reviewed change carries, for copying out: its value, or the change as described. */
    function copyableText(op) {
        const value = payloadValue(op);
        if (value != null) return String(value);
        // A field change of any family: its whole value, never the bounded preview.
        const payload = op.payload || {};
        if (typeof payload.value === 'string') return payload.value;
        if (typeof payload.text === 'string') return payload.text;
        return describe(op) + '\n' + JSON.stringify(payload, null, 2);
    }

    const typedFields = new WeakSet();
    /* Fields that save what is typed, so they do not tell what is unsent; their owners do (`editorDrafts`). */
    const SAVING_FIELDS = '.prks-private-notes-input, [data-prks-role="research-notes-editor"], .prks-work-passages,'
        + ' [data-prks-draft-saved], #settings-modal';
    const TYPED_FIELDS = 'textarea, input:not([type]), input[type=text], input[type=url], input[type=number]';
    root.document?.addEventListener('input', event => {
        if (event.target instanceof Element && event.target.matches(TYPED_FIELDS)
            && !event.target.closest('#prks-sign-in, [role=search], [role=toolbar], .prks-name-filter')) typedFields.add(event.target);
    }, true);

    /** What an editor that keeps its text outside its fields holds and has not saved, also in a tab behind this one. */
    function editorDrafts() {
        const values = [];
        const changed = (draft, saved) => {
            for (const name of Object.keys(draft && saved ? saved : {})) {
                const value = String(draft[name] ?? '').trim();
                if (value && value !== String(saved[name] ?? '').trim()) values.push(value);
            }
        };
        root.prksForEachLiveTabContext?.(ctx => {
            const ui = ctx.ui;
            if (ui?.workDetailsMode === 'metadata') changed(ui.workMetaDraft, ui.workMetaBaseline);
            if (ui?.personDetailEditing) changed(ui.personProfileDraft, ui.personProfileDraft?.fieldBaseline);
            values.push(...(root.prksChangedPassageTitles?.(ctx) || []));
        });
        return values;
    }

    /** Text the browser keeps for editors that did not save it: of this page, its hidden tabs and earlier pages. */
    async function keptDrafts() {
        const parts = [];
        try {
            const recovery = root.prksEditorRecovery?.runtime?.();
            if (!recovery) return parts;
            await recovery.start();
            await Promise.all(recovery.writers.writers().map(writer => writer.flush().catch(() => undefined)));
            for (const record of await recovery.store.listAll()) {
                const row = record.status === 'discarded' ? null : await recovery.store.getBody(record.draftId);
                if (!row) continue;
                if (record.kind !== 'project-record') {
                    parts.push({ text: row.body });
                    continue;
                }
                const { changes, fields } = JSON.parse(row.body);
                const typed = new Set(Object.values(changes).map(value => value.trim()));
                parts.push(...fields.filter(field => typed.has(field.value.trim())).map(field => ({ label: field.label, text: field.value })));
            }
        } catch (_) {
            // Recovery storage is not available: the open editors above still give their text.
        }
        return parts;
    }

    /** Pins wait beside the queue. */
    const waitingPins = () => (root.prksPins ? root.prksPins.unsentText() : []);

    /** Everything written here that the server does not have, as plain text, for a user who cannot sign in. */
    root.prksUnsentText = async () => {
        const parts = [];
        const store = root.prksSync && root.prksSync.store;
        // What a restore of the Library took out of the queue exists only here too.
        const restored = store && typeof store.listRestored === 'function' ? await store.listRestored() : [];
        const operations = restored.concat(store ? await store.listOperations() : []);
        for (const op of operations) {
            if (op.status === 'acknowledged' || op.operation === 'MARK_WORK_OPENED') continue;
            const text = copyableText(op);
            const label = reviewLabel(op);
            parts.push(label ? label + '\n' + text : text);
        }
        parts.push(...waitingPins());
        // Text in a form that is still open was never queued.
        const listed = new Set(parts.flatMap(part => [part.trim(), part.slice(part.indexOf('\n') + 1).trim()]));
        document.querySelectorAll(TYPED_FIELDS).forEach(field => {
            const text = field.value.trim();
            if (!text || !typedFields.has(field) || field.readOnly || field.closest(SAVING_FIELDS)
                || !field.checkVisibility() || listed.has(text)) return;
            const label = field.labels && field.labels[0] && field.labels[0].textContent.trim();
            parts.push(label ? label + '\n' + text : text);
            listed.add(text);
        });
        const notes = root.prksUnsavedResearchNotes ? root.prksUnsavedResearchNotes() : [];
        const reminders = root.prksUnsavedReminders ? root.prksUnsavedReminders() : [];
        for (const text of editorDrafts().concat(notes, reminders)) {
            if (!text.trim() || listed.has(text.trim())) continue;
            parts.push(text);
            listed.add(text.trim());
        }
        for (const { label, text } of await keptDrafts()) {
            if (!text.trim() || listed.has(text.trim())) continue;
            parts.push(label ? label + '\n' + text : text);
            listed.add(text.trim());
        }
        return parts.join('\n\n');
    };

    /*
     * Changes made before this Library was restored on the server (§10.4).
     * They were never sent under the new epoch and never will be: the user
     * copies out what is worth keeping and discards the rest. Nothing here
     * is deleted on its own.
     */
    async function renderRestored(section, host, current) {
        if (typeof root.prksSync.store.listRestored !== 'function') return;
        const kept = await root.prksSync.store.listRestored();
        // Read before a sign-out completed after it: shown to no one.
        if (scopeRetired() || !current()) return;
        const forRole = kept.filter(op => op.held_for === 'role');
        renderKept(section, host, kept.filter(op => op.held_for !== 'role'),
            'sync.restored.heading', 'sync.restored.discardMessage');
        renderKept(section, host, forRole, 'libraryRole.held.heading', 'libraryRole.held.discardMessage');
    }

    function renderKept(section, host, restored, headingKey, discardMessageKey) {
        if (!restored.length) return;
        const heading = document.createElement('p');
        heading.dataset.prksRole = 'restored-changes-heading';
        heading.textContent = root.prksI18n.t(headingKey, { count: restored.length });
        section.appendChild(heading);
        for (const op of restored) {
            const row = document.createElement('p');
            row.dataset.prksRole = 'restored-change';
            row.dataset.opId = op.op_id;
            const title = document.createElement('span');
            title.textContent = describe(op);
            row.appendChild(title);
            appendDetails(row, op, false);
            const copy = copyButton(op, row);
            const discard = document.createElement('button');
            discard.type = 'button';
            discard.className = 'prks-btn prks-btn--quiet-danger prks-btn--sm';
            discard.textContent = root.prksI18n.t('sync.restored.discard');
            discard.onclick = async () => {
                // This row may be the only copy of what was typed: never on one click.
                const confirmed = typeof root.prksConfirmDestructive === 'function' && await root.prksConfirmDestructive({
                    title: root.prksI18n.t('sync.discardTitle'),
                    message: root.prksI18n.t(discardMessageKey),
                    confirmLabel: root.prksI18n.t('sync.discardConfirm'),
                });
                if (!confirmed) return;
                discard.disabled = true;
                try {
                    await root.prksSync.store.discardRestored(op.op_id);
                    await root.prksRenderSyncDiagnostics(host);
                } catch (_) {
                    discard.disabled = false;
                    discard.textContent = root.prksI18n.t('sync.discardRetry');
                }
            };
            row.append(copy, document.createTextNode(' '), discard);
            section.appendChild(row);
        }
    }

    root.prksChangeText = copyableText;

    /** A refused change in the user's words: what it was, and why it was not saved. */
    /* A page lists several refusals, so one without a name keeps its id. */
    root.prksRefusedChange = op => {
        const named = !/^DELETE_/.test(op.operation) || (op.local_context && op.local_context.label);
        return { what: describe(op) + (named ? '' : ' ' + op.entity_id), why: conflictDetail(op).trim() };
    };

    /* Renders overlap (a refresh while the panel opens): only the latest may fill the section. */
    const renders = new WeakMap();

    function appendDetails(row, op, showStatus) {
        row.className = 'prks-sync-change';
        const details = document.createElement('span');
        details.className = 'prks-sync-change__details';
        details.textContent = op.entity_id + sizeNote(op);
        if (showStatus) {
            const state = document.createElement('span');
            state.className = 'prks-sync-change__state';
            if (op.status === 'conflict' || op.last_error) state.className += ' prks-sync-change__state--attention';
            state.textContent = status(op);
            details.append(document.createTextNode(' · '), state, document.createTextNode(conflictDetail(op)));
        }
        row.appendChild(details);
    }

    function part(className, text, icon) {
        const el = document.createElement('span');
        el.className = className;
        el.textContent = text;
        if (icon && typeof root.prksIcon === 'function') {
            el.insertAdjacentHTML('afterbegin', root.prksIcon(icon, { size: 'sm' }));
        }
        return el;
    }

    /* A new reading of the list draws the rows again, also while a text is being copied. */
    const copiedOperations = new Set();
    const copyButtons = new Map();

    function copyButton(op, row) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'prks-btn prks-btn--secondary prks-btn--sm';
        copy.textContent = root.prksI18n.t(copiedOperations.has(op.op_id) ? 'common.status.copied' : 'sync.copyText');
        copyButtons.set(op.op_id, copy);
        copy.onclick = async () => {
            if (scopeRetired()) {
                row.remove();
                return;
            }
            try {
                await root.prksCopyTextToClipboard(copyableText(op));
                if (!copyButtons.has(op.op_id)) return;
                copiedOperations.add(op.op_id);
                copyButtons.get(op.op_id).textContent = root.prksI18n.t('common.status.copied');
            } catch (_) {
                const shown = copyButtons.get(op.op_id);
                if (shown) shown.textContent = root.prksI18n.t('sync.copyRetry');
            }
        };
        return copy;
    }

    function forgetCopies(operations) {
        const listed = new Set(operations.map(op => op.op_id));
        for (const id of [...copyButtons.keys()].filter(id => !listed.has(id))) {
            copyButtons.delete(id);
            copiedOperations.delete(id);
        }
    }

    // A preview can hide the only difference. Decisions here require two
    // complete scalar values and the server revision used by the outbox.
    function comparableField(op, result) {
        const comparable = op.operation === 'SET_WORK_METADATA_FIELD' ||
            (op.operation === 'SET_NOTE_FIELD' && op.payload.field === 'title');
        if (!result || result.code !== 'REVISION_CONFLICT' || !comparable ||
            !Number.isSafeInteger(result.current_revision) || result.current_revision < 0 ||
            typeof result.current_preview === 'string' || typeof result.current_value !== 'string' ||
            typeof op.payload.value !== 'string' ||
            result.current_value.length > PREVIEW_CHARS || op.payload.value.length > PREVIEW_CHARS) return null;
        return reviewLabel(op);
    }

    /* The changed run between two values, split on whitespace and on URL and
     * identifier separators so one changed segment stands out. The parts join
     * back to the original value. */
    function changedSpan(value, other) {
        const split = /([\s./?&=#:-]+)/u;
        const parts = value.split(split);
        const peer = other.split(split);
        let start = 0;
        let end = parts.length;
        let peerEnd = peer.length;
        while (start < end && parts[start] === peer[start]) start++;
        while (end > start && peerEnd > start && parts[end - 1] === peer[peerEnd - 1]) {
            end--;
            peerEnd--;
        }
        return {
            prefix: parts.slice(0, start).join(''),
            change: parts.slice(start, end).join(''),
            suffix: parts.slice(end).join(''),
        };
    }
    root.prksChangedSpan = changedSpan;

    // The original strings stay selectable and are never parsed as markup.
    function comparedText(value, other) {
        const el = part('prks-sync-side__value', '');
        if (!value) {
            el.textContent = root.prksI18n.t('sync.review.empty');
            el.className += ' prks-sync-side__value--empty';
            return el;
        }
        const span = changedSpan(value, other);
        el.append(document.createTextNode(span.prefix));
        if (span.change) el.appendChild(part('prks-sync-side__difference', span.change));
        el.append(document.createTextNode(span.suffix));
        return el;
    }

    function side(kind, heading, icon, value, ...actions) {
        const pane = part('prks-sync-side prks-sync-side--' + kind, '');
        const row = part('prks-sync-side__actions', '');
        row.append(...actions);
        pane.append(part('prks-sync-side__heading', heading, icon), value, row);
        return pane;
    }

    function reviewLabel(op) {
        const t = root.prksI18n.t;
        if (op.operation === 'SET_WORK_PRIVATE_NOTE') return t('sync.field.reminders');
        if (op.operation === 'SET_WORK_RESEARCH_NOTE') return t('sync.field.researchNotes');
        if (op.operation === 'SET_NOTE_FIELD') return t(op.payload.field === 'title' ? 'sync.field.noteTitle' : 'sync.field.noteText');
        if (op.operation === 'SET_WORK_METADATA_FIELD' || op.operation === 'SET_PERSON_METADATA_FIELD') {
            const labels = op.operation === 'SET_WORK_METADATA_FIELD'
                ? root.PRKS_SYNCED_WORK_FIELD_LABELS : root.PRKS_PERSON_FIELD_LABELS;
            return (labels || {})[op.payload.field] || op.payload.field;
        }
        return null;
    }

    function reviewChange(row, op, link, field, merged, current) {
        const t = root.prksI18n.t;
        const result = op.server_result;
        const file = merged && merged.noun === 'file';
        const label = field || reviewLabel(op);
        row.className = 'prks-sync-review';
        row.dataset.prksRole = merged ? 'merged-change' : 'field-conflict';
        const header = part('prks-sync-review__header', '');
        const state = merged ? t(file ? 'sync.review.fileMerged' : 'sync.review.personMerged') : t('sync.editor.conflict');
        // Merged-away IDs redirect to the kept record. Offer that destination once.
        const title = merged ? part('prks-sync-review__subject', label || t('sync.review.device')) : link;
        if (!merged) link.textContent = field + ' · ' + op.entity_id;
        header.append(title, part('prks-sync-review__state', state, merged ? 'git-merge' : 'git-compare'));
        const panels = part('prks-sync-review__sides', '');
        const error = part('prks-sync-review__error', '');
        error.setAttribute('role', 'alert');
        row.append(header, panels);
        const decision = (choice, caption) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'prks-btn prks-btn--sm ' + (merged ? 'prks-btn--quiet-danger' : 'prks-btn--secondary');
            button.textContent = caption;
            button.onclick = async () => {
                if (scopeRetired() || !current()) return;
                const restoreFocus = row.contains(document.activeElement);
                const apply = choice === 'apply';
                const confirmed = typeof root.prksConfirmDestructive === 'function' &&
                    await root.prksConfirmDestructive({
                        title: merged ? t('sync.discardTitle') : t(apply ? 'sync.review.applyTitle' : 'sync.review.keepTitle'),
                        message: merged ? t(file ? 'sync.merged.discardFileMessage' : 'sync.merged.discardPersonMessage')
                            : t(apply ? 'sync.review.applyMessage' : 'sync.review.keepMessage', { field, id: op.entity_id }),
                        confirmLabel: merged ? t('sync.discardConfirm') : caption,
                        danger: !apply,
                    });
                if (!confirmed || scopeRetired() || !current()) return;
                const buttons = row.querySelectorAll('button');
                for (const item of buttons) item.disabled = true;
                error.textContent = '';
                try {
                    await root.prksSync.resolveConflict(op, choice);
                } catch (_) {
                    for (const item of buttons) item.disabled = false;
                    error.textContent = t('sync.review.failed');
                    return;
                }
                if (scopeRetired()) return;
                if (!apply) notifyDiscard(op);
                if (!current()) return;
                const heading = document.getElementById('prks-settings-offline-heading');
                if (heading && restoreFocus && !heading.closest('[hidden], [inert], .hidden') &&
                    (document.activeElement === document.body || row.contains(document.activeElement))) {
                    heading.focus({ preventScroll: true });
                }
                row.remove();
                await root.prksLoadOfflineCacheStatus();
            };
            return button;
        };

        if (merged) {
            // A redirect supplies only an ID. Never replay an edit on a different entity.
            const kept = document.createElement('a');
            kept.href = merged.href;
            kept.dataset.prksRole = merged.role;
            kept.className = 'prks-btn prks-btn--secondary prks-btn--sm';
            kept.textContent = merged.label;
            const target = t(file ? 'sync.review.keptFile' : 'sync.review.keptPerson',
                { id: file ? result.target_work_id : result.target_person_id });
            const local = label ? bounded(payloadValue(op) ?? op.payload.value) : describe(op);
            panels.append(
                side('device', t('sync.review.device') + sizeNote(op), 'monitor',
                    part('prks-sync-side__value', local || t('sync.review.empty')), copyButton(op, row)),
                side('server', target, file ? 'file-text' : 'user',
                    part('prks-sync-side__value', t('sync.review.manual')), kept));
            row.appendChild(decision('discard', t('sync.discardLocal')));
        } else {
            panels.append(
                side('device', t('sync.review.device'), 'monitor', comparedText(op.payload.value, result.current_value),
                    decision('apply', t('sync.review.apply')), copyButton(op, row)),
                side('server', t('sync.review.server'), 'cloud', comparedText(result.current_value, op.payload.value),
                    decision('discard', t('sync.review.keep'))));
        }
        row.appendChild(error);
    }

    function notifyDiscard(op) {
        if (typeof root.prksResearchNotesConflictDiscarded === 'function') root.prksResearchNotesConflictDiscarded(op);
        if (typeof root.prksWorkPrivateNoteConflictDiscarded === 'function') root.prksWorkPrivateNoteConflictDiscarded(op);
    }

    root.prksRenderSyncDiagnostics = async (host, active = () => true) => {
        let section = host.parentElement.querySelector('[data-sync-diagnostics]');
        if (!section) {
            section = document.createElement('div');
            section.dataset.syncDiagnostics = '';
            host.after(section);
        }
        const turn = (renders.get(section) || 0) + 1;
        renders.set(section, turn);
        const current = () => renders.get(section) === turn && active();
        clearOnRetire();
        if (scopeRetired()) {
            section.replaceChildren();
            return;
        }
        const operations = (await root.prksSync.store.listOperations())
            .filter(op => op.status !== 'acknowledged');
        if (scopeRetired() || !current()) return;
        section.replaceChildren();
        forgetCopies(operations);
        // Decisions stay ahead of routine queue traffic, in their original relative order.
        operations.sort((a, b) => Number(b.status === 'conflict') - Number(a.status === 'conflict'));
        for (const op of operations) {
            const row = document.createElement('p');
            const link = document.createElement('a');
            link.href = isProjectOperation(op)
                ? '#/projects/' + encodeURIComponent(root.prksProjectIdOfOperation(op) || '')
                : op.entity_type === 'note'
                ? '#/notes/' + encodeURIComponent(op.entity_id)
                : op.entity_type === 'folder'
                ? '#/folders/' + encodeURIComponent(op.entity_id)
                : op.entity_type === 'person'
                ? '#/people/' + encodeURIComponent(op.entity_id)
                : op.entity_type === 'person-group'
                    ? '#/people/groups/' + encodeURIComponent(op.entity_id)
                    : op.entity_type === 'position'
                        ? '#/positions/' + encodeURIComponent(op.entity_id)
                    : op.entity_type === 'concept'
                        ? '#/concepts/' + encodeURIComponent(op.entity_id)
                    : op.entity_type === 'argument'
                        ? '#/arguments/' + encodeURIComponent(op.entity_id)
                    : op.entity_type === 'playlist'
                        ? '#/playlists/' + encodeURIComponent(op.entity_id)
                    : op.entity_type === 'tag'
                        ? '#/tags'
                    : op.entity_type === 'passage'
                        ? '#/works/' + encodeURIComponent((op.local_context && op.local_context.work_id) || '')
                    : '#/works/' + encodeURIComponent(op.entity_id);
            const result = op.status === 'conflict' ? op.server_result : null;
            const merged = result && result.code === 'WORK_MERGED' && result.target_work_id
                ? { href: '#/works/' + encodeURIComponent(result.target_work_id), noun: 'file',
                    role: 'merged-change-target', label: root.prksI18n.t('sync.merged.openFile') }
                : result && result.code === 'PERSON_MERGED' && result.target_person_id
                    ? { href: '#/people/' + encodeURIComponent(result.target_person_id), noun: 'person',
                        role: 'merged-person-target', label: root.prksI18n.t('sync.merged.openPerson') }
                    : null;
            const field = comparableField(op, result);
            if (field || merged) {
                reviewChange(row, op, link, field, merged, current);
                section.appendChild(row);
                continue;
            }
            link.textContent = describe(op);
            row.appendChild(link);
            appendDetails(row, op, true);
            // The row shows a bounded preview; removing this browser's data deletes the only whole copy.
            row.append(document.createTextNode(' '), copyButton(op, row));
            if (op.status === 'conflict') {
                const discard = document.createElement('button');
                discard.type = 'button';
                discard.className = 'prks-btn prks-btn--quiet-danger prks-btn--sm';
                discard.textContent = root.prksI18n.t('sync.discardLocal');
                discard.onclick = async () => {
                    discard.disabled = true;
                    try {
                        await root.prksSync.resolveConflict(op, 'discard');
                        notifyDiscard(op);
                        await root.prksRenderSyncDiagnostics(host);
                    } catch (_) {
                        discard.disabled = false;
                        discard.textContent = root.prksI18n.t('sync.discardRetry');
                    }
                };
                row.appendChild(discard);
            }
            section.appendChild(row);
        }
        for (const text of waitingPins()) {
            const row = document.createElement('p');
            row.dataset.prksRole = 'waiting-pin';
            row.textContent = text;
            section.appendChild(row);
        }
        if (typeof root.prksRefreshIcons === 'function') root.prksRefreshIcons();
        await renderRestored(section, host, current);
    };
})(typeof window === 'undefined' ? globalThis : window);
