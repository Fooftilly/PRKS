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
        if (op.operation === 'SET_WORK_METADATA_FIELD') return op.payload.value;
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
        if (op.last_error) return t('sync.status.failed');
        return root.prksOfflineRuntimeState() === 'online' ? t('sync.status.waiting') : t('sync.status.offline');
    }

    const DELETION_KEYS = {
        folder: ['sync.op.deleteFolder', 'sync.op.deleteFolderUnnamed'],
        position: ['sync.op.deletePosition', 'sync.op.deletePositionUnnamed'],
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
            state: 'projects.detail.state' }),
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

    /* The projection each family's intent was overlaying. Explicit per family
     * and never an `else`: a family this list does not know invalidates the
     * Work alone, which is always true, rather than some other family's
     * projection, which is always wrong. */
    const DISCARD_INVALIDATES = Object.freeze({
        SET_WORK_METADATA_FIELD: 'work-metadata-state',
        SET_WORK_SOURCE: 'work-source-state',
        CREATE_FOLDER: 'folder-state',
        SET_FOLDER_FIELD: 'folder-state',
        DELETE_FOLDER: 'folder-state',
        /* Reached through the Work branch, which is where a filing belongs: the
         * folder a Work is in is a field on the WORK. */
        SET_WORK_FOLDER: 'work-folder-state',
        CREATE_POSITION: 'position-state',
        SET_POSITION_FIELD: 'position-state',
        DELETE_POSITION: 'position-state',
        /* Keyed by the Work in the operation's local context, in `invalidate()`. */
        CREATE_PASSAGE: 'work-passages',
        SET_PASSAGE_FIELDS: 'work-passages',
        DELETE_PASSAGE: 'work-passages',
        CREATE_ARGUMENT: 'argument-state',
        SET_ARGUMENT_FIELD: 'argument-state',
        SET_ARGUMENT_SOURCES: 'argument-state',
        SET_ARGUMENT_TARGETS: 'argument-state',
        DELETE_ARGUMENT: 'argument-state',
        CREATE_CONCEPT: 'concept-state',
        SET_CONCEPT_FIELD: 'concept-state',
        SET_CONCEPT_IDENTITY: 'concept-state',
        SET_CONCEPT_PARENTS: 'concept-state',
        DELETE_CONCEPT: 'concept-state',
        CREATE_PLAYLIST: 'playlist-state',
        SET_PLAYLIST_FIELD: 'playlist-state',
        REORDER_PLAYLIST_ITEMS: 'playlist-state',
        DELETE_PLAYLIST: 'playlist-state',
        /* Reached through the Work branch, which is where a membership
         * belongs: the playlist a video is in is a field on the WORK. */
        SET_WORK_PLAYLIST: 'work-playlist-state',
        CREATE_TAG: 'tags:index',
        DELETE_TAG: 'tags:index',
        MERGE_TAG: 'tags:index',
        CREATE_WORK: 'work',
        DELETE_WORK: 'work',
        ADD_WORK_TAG: 'work-tag-options',
        REMOVE_WORK_TAG: 'work-tag-options',
        ADD_FOLDER_TAG: 'folder-tag-options',
        REMOVE_FOLDER_TAG: 'folder-tag-options',
        ADD_WORK_PERSON_ROLE: 'work-people-state',
        REMOVE_WORK_PERSON_ROLE: 'work-people-state',
        SET_WORK_PERSON_ROLE_CREDIT: 'work-people-state',
        CREATE_PDF_ANNOTATION: 'work-annotations-snapshot',
        SET_PDF_ANNOTATION: 'work-annotations-snapshot',
        DELETE_PDF_ANNOTATION: 'work-annotations-snapshot',
        CREATE_PERSON: 'person',
        DELETE_PERSON: 'person',
        /* Reached only through the Work branch below, which a Person-scoped
         * operation never takes -- `invalidate()` answers `person` entities
         * first, because the whole People read model carries every profile
         * field. Listed anyway so the registry stays the readable answer to
         * "what does discarding this stale?" for every durable family. */
        SET_PERSON_METADATA_FIELD: 'person',
        /* Reached only through the `person-group` branch of `invalidate()`,
         * for the same reason the Person entry above is. Listed so the
         * registry stays the readable answer to "what does discarding this
         * stale?" for every durable family. */
        CREATE_PERSON_GROUP: 'person-group-state',
        SET_PERSON_GROUP_FIELD: 'person-group-state',
        ADD_PERSON_GROUP_MEMBER: 'person-group-state',
        REMOVE_PERSON_GROUP_MEMBER: 'person-group-state',
        DELETE_PERSON_GROUP: 'person-group-state',
    });

    /** The cached read models a discarded operation's intent was overlaying. */
    function invalidate(op) {
        // A Research Project's cache holds acknowledged values only: a discarded intent leaves it current.
        if (isProjectOperation(op)) return;
        if (op.entity_type === 'person') {
            if (typeof root.prksOfflineMarkPeopleChanged === 'function') {
                root.prksOfflineMarkPeopleChanged();
            } else {
                root.prksOfflineMarkEntityChanged('person', op.entity_id);
            }
            return;
        }
        if (op.entity_type === 'folder') {
            /* The whole hierarchy: a discarded creation leaves a library that
             * was showing a folder the server never stored, and a discarded
             * deletion one that was hiding a folder it still has. */
            if (typeof root.prksOfflineMarkFoldersChanged === 'function') {
                root.prksOfflineMarkFoldersChanged();
            }
            root.prksOfflineMarkEntityChanged('folder-state', op.entity_id);
            return;
        }
        if (op.entity_type === 'position') {
            /* The whole list: a discarded creation leaves one showing a
             * Position the server never stored, and a discarded rename one
             * showing a name nobody chose. */
            if (typeof root.prksOfflineMarkPositionsChanged === 'function') {
                root.prksOfflineMarkPositionsChanged();
            }
            root.prksOfflineMarkEntityChanged('position-state', op.entity_id);
            return;
        }
        if (op.entity_type === 'passage') {
            const workId = op.local_context && op.local_context.work_id;
            if (workId) root.prksOfflineMarkEntityChanged('work-passages', workId);
            return;
        }
        if (op.entity_type === 'argument') {
            if (typeof root.prksOfflineMarkArgumentsChanged === 'function') {
                root.prksOfflineMarkArgumentsChanged();
            }
            if (typeof root.prksOfflineMarkPositionsChanged === 'function') {
                root.prksOfflineMarkPositionsChanged();
            }
            root.prksOfflineMarkEntityChanged('argument-state', op.entity_id);
            if (typeof root.prksOfflineMarkResearchGraphCoreChanged === 'function') {
                root.prksOfflineMarkResearchGraphCoreChanged();
            }
            if (typeof root.prksOfflineMarkResearchGraphPeopleChanged === 'function') {
                root.prksOfflineMarkResearchGraphPeopleChanged();
            }
            return;
        }
        if (op.entity_type === 'concept') {
            /* The whole vocabulary: a discarded creation leaves an index that
             * was showing a Concept the server never stored, a discarded
             * rename one showing a name nobody chose, and a discarded
             * reparent a hierarchy that describes no edge. */
            if (typeof root.prksOfflineMarkConceptsChanged === 'function') {
                root.prksOfflineMarkConceptsChanged();
            }
            root.prksOfflineMarkEntityChanged('concept-state', op.entity_id);
            return;
        }
        if (op.entity_type === 'playlist') {
            /* The whole catalogue: a discarded creation leaves an index that
             * was showing a playlist the server never stored, and a discarded
             * deletion one that was hiding a playlist it still has. */
            if (typeof root.prksOfflineMarkPlaylistsChanged === 'function') {
                root.prksOfflineMarkPlaylistsChanged();
            }
            root.prksOfflineMarkEntityChanged('playlist-state', op.entity_id);
            return;
        }
        if (op.entity_type === 'tag') {
            /* The whole vocabulary, not one row: a discarded creation leaves a
             * catalogue that was showing a Tag the server never stored, and a
             * discarded deletion one that was hiding a Tag it still has. */
            if (typeof root.prksOfflineMarkTagsChanged === 'function') {
                root.prksOfflineMarkTagsChanged();
            }
            return;
        }
        if (op.entity_type === 'person-group') {
            if (typeof root.prksOfflineMarkPersonGroupsChanged === 'function') {
                root.prksOfflineMarkPersonGroupsChanged();
            } else {
                root.prksOfflineMarkEntityChanged('person-group', op.entity_id);
            }
            /* The revisions this edit was measured against are cached
             * separately from the group itself, and a membership discarded
             * here leaves the PERSON's side of the pair stale too -- the two
             * projections describe the same scopes from opposite ends. */
            root.prksOfflineMarkEntityChanged('person-group-state', op.entity_id);
            const personId = op.payload && op.payload.person_id;
            if (personId) {
                root.prksOfflineMarkEntityChanged('person-group-memberships', personId);
                if (typeof root.prksOfflineMarkPeopleChanged === 'function') {
                    root.prksOfflineMarkPeopleChanged();
                }
            }
            return;
        }
        root.prksOfflineMarkEntityChanged('work', op.entity_id);
        const projection = DISCARD_INVALIDATES[op.operation];
        if (projection) root.prksOfflineMarkEntityChanged(projection, op.entity_id);
        if (root.PRKS_PDF_ANNOTATION_OPERATION_TYPES &&
            root.PRKS_PDF_ANNOTATION_OPERATION_TYPES.indexOf(op.operation) !== -1) {
            root.prksOfflineMarkEntityChanged('work-annotations-snapshot', op.entity_id);
        }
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
        CONCEPT_EXISTS: 'sync.refusal.conceptExists',
        AMBIGUOUS_CONCEPT: 'sync.refusal.ambiguousConcept',
        ALIAS_CONFLICT: 'sync.refusal.aliasConflict',
        CONCEPT_CYCLE: 'sync.refusal.conceptCycle',
        CONCEPT_IN_USE: 'sync.refusal.conceptInUse',
        ENTITY_NOT_FOUND: 'sync.refusal.entityNotFound',
        INVALID_ENVELOPE: 'sync.refusal.invalidEnvelope',
    });

    const PROJECT_REFUSALS = Object.freeze({
        ENTITY_NOT_FOUND: 'sync.refusal.project.gone',
        PROJECT_NOT_FOUND: 'sync.refusal.project.projectNotFound',
        QUESTION_NOT_FOUND: 'sync.refusal.project.questionNotFound',
        PARENT_NOT_FOUND: 'sync.refusal.project.parentNotFound',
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
        if (op.operation === 'REORDER_PLAYLIST_ITEMS') {
            return ' ' + t('sync.refusal.playlistReordered');
        }
        /* The hierarchy carries no "current value" either -- a deep one's ids
         * would not fit the durable result -- so it says what happened. */
        if (op.operation === 'SET_CONCEPT_PARENTS') {
            return ' ' + t('sync.refusal.conceptReparented');
        }
        if (op.operation === 'SET_ARGUMENT_SOURCES' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' ' + t('sync.refusal.sourcesChanged', { revision: String(result.current_revision) });
        }
        if (op.operation === 'SET_ARGUMENT_TARGETS' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' ' + t('sync.refusal.targetsChanged', { revision: String(result.current_revision) });
        }
        if ((op.operation === 'SET_WORK_RESEARCH_NOTE' || op.operation === 'SET_WORK_PRIVATE_NOTE') &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            const key = op.operation === 'SET_WORK_RESEARCH_NOTE'
                ? 'sync.refusal.researchNotesChanged'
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
        if (typeof result.current_value !== 'string') return '';
        return ' ' + t('sync.refusal.serverValue', { value: bounded(result.current_value) });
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

    /*
     * Changes made before this Library was restored on the server (§10.4).
     * They were never sent under the new epoch and never will be: the user
     * copies out what is worth keeping and discards the rest. Nothing here
     * is deleted on its own.
     */
    async function renderRestored(section, host, current) {
        if (typeof root.prksSync.store.listRestored !== 'function') return;
        const restored = await root.prksSync.store.listRestored();
        // Read before a sign-out completed after it: shown to no one.
        if (scopeRetired() || !current() || !restored.length) return;
        const heading = document.createElement('p');
        heading.dataset.prksRole = 'restored-changes-heading';
        heading.textContent = root.prksI18n.t('sync.restored.heading', { count: restored.length });
        section.appendChild(heading);
        for (const op of restored) {
            const row = document.createElement('p');
            row.dataset.prksRole = 'restored-change';
            row.dataset.opId = op.op_id;
            row.appendChild(document.createTextNode(describe(op) + ' · ' + op.entity_id + sizeNote(op) + ' '));
            const copy = document.createElement('button');
            copy.type = 'button';
            copy.className = 'prks-btn prks-btn--secondary prks-btn--sm';
            copy.textContent = root.prksI18n.t('sync.copyText');
            copy.onclick = async () => {
                if (scopeRetired()) {
                    row.remove();
                    return;
                }
                try {
                    await root.prksCopyTextToClipboard(copyableText(op));
                    copy.textContent = root.prksI18n.t('common.status.copied');
                } catch (_) {
                    copy.textContent = root.prksI18n.t('sync.copyRetry');
                }
            };
            const discard = document.createElement('button');
            discard.type = 'button';
            discard.className = 'prks-btn prks-btn--secondary prks-btn--sm';
            discard.textContent = root.prksI18n.t('sync.restored.discard');
            discard.onclick = async () => {
                // This row may be the only copy of what was typed: never on one click.
                const confirmed = typeof root.prksConfirmDestructive === 'function' && await root.prksConfirmDestructive({
                    title: root.prksI18n.t('sync.discardTitle'),
                    message: root.prksI18n.t('sync.restored.discardMessage'),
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

    /** A refused change in the user's words: what it was, and why it was not saved. */
    /* A page lists several refusals, so one without a name keeps its id. */
    root.prksRefusedChange = op => {
        const named = !/^DELETE_/.test(op.operation) || (op.local_context && op.local_context.label);
        return { what: describe(op) + (named ? '' : ' ' + op.entity_id), why: conflictDetail(op).trim() };
    };

    /* Renders overlap (a refresh while the panel opens): only the latest may fill the section. */
    const renders = new WeakMap();

    root.prksRenderSyncDiagnostics = async host => {
        let section = host.parentElement.querySelector('[data-sync-diagnostics]');
        if (!section) {
            section = document.createElement('div');
            section.dataset.syncDiagnostics = '';
            host.after(section);
        }
        const turn = (renders.get(section) || 0) + 1;
        renders.set(section, turn);
        const current = () => renders.get(section) === turn;
        section.replaceChildren();
        clearOnRetire();
        if (scopeRetired()) return;
        const operations = (await root.prksSync.store.listOperations())
            .filter(op => op.status !== 'acknowledged');
        if (scopeRetired() || !current()) return;
        for (const op of operations) {
            const row = document.createElement('p');
            const link = document.createElement('a');
            link.href = isProjectOperation(op)
                ? '#/projects/' + encodeURIComponent(root.prksProjectIdOfOperation(op) || '')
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
            link.textContent = describe(op);
            row.append(link, document.createTextNode(
                ' · ' + op.entity_id + sizeNote(op) + ' · ' + status(op) + conflictDetail(op) + ' '));
            /* The merged entity's route now opens the one it was merged into,
             * and its editor with it: this row is the only full copy left of
             * what was typed. Reapplying it to the kept one is not offered yet. */
            const result = op.status === 'conflict' ? op.server_result : null;
            const merged = result && result.code === 'WORK_MERGED' && result.target_work_id
                ? { href: '#/works/' + encodeURIComponent(result.target_work_id), noun: 'file',
                    role: 'merged-change-target', label: root.prksI18n.t('sync.merged.openFile') }
                : result && result.code === 'PERSON_MERGED' && result.target_person_id
                    ? { href: '#/people/' + encodeURIComponent(result.target_person_id), noun: 'person',
                        role: 'merged-person-target', label: root.prksI18n.t('sync.merged.openPerson') }
                    : null;
            if (merged) {
                row.dataset.prksRole = 'merged-change';
                const kept = document.createElement('a');
                kept.href = merged.href;
                kept.dataset.prksRole = merged.role;
                kept.textContent = merged.label;
                const copy = document.createElement('button');
                copy.type = 'button';
                copy.className = 'prks-btn prks-btn--secondary prks-btn--sm';
                copy.textContent = root.prksI18n.t('sync.copyText');
                copy.onclick = async () => {
                    if (scopeRetired()) {
                        row.remove();
                        return;
                    }
                    try {
                        await root.prksCopyTextToClipboard(copyableText(op));
                        copy.textContent = root.prksI18n.t('common.status.copied');
                    } catch (_) {
                        copy.textContent = root.prksI18n.t('sync.copyRetry');
                    }
                };
                row.append(kept, document.createTextNode(' '), copy, document.createTextNode(' '));
            }
            if (op.status === 'conflict') {
                const discard = document.createElement('button');
                discard.type = 'button';
                discard.className = 'prks-btn prks-btn--secondary prks-btn--sm';
                discard.textContent = root.prksI18n.t('sync.discardLocal');
                discard.onclick = async () => {
                    if (merged) {
                        const confirmed = typeof root.prksConfirmDestructive === 'function' &&
                            await root.prksConfirmDestructive({
                                title: root.prksI18n.t('sync.discardTitle'),
                                message: merged.noun === 'file'
                                    ? root.prksI18n.t('sync.merged.discardFileMessage')
                                    : root.prksI18n.t('sync.merged.discardPersonMessage'),
                                confirmLabel: root.prksI18n.t('sync.discardConfirm'),
                            });
                        if (!confirmed) return;
                    }
                    discard.disabled = true;
                    try {
                        invalidate(op);
                        await root.prksSync.store.resolveConflict(op.op_id, false);
                        if (typeof root.prksResearchNotesConflictDiscarded === 'function') {
                            root.prksResearchNotesConflictDiscarded(op);
                        }
                        if (typeof root.prksWorkPrivateNoteConflictDiscarded === 'function') {
                            root.prksWorkPrivateNoteConflictDiscarded(op);
                        }
                        root.prksSync.changed();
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
        await renderRestored(section, host, current);
    };
})(typeof window === 'undefined' ? globalThis : window);
