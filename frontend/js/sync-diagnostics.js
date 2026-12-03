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
        return ' · ' + Math.ceil(bytes / 1024) + ' KB';
    }

    function status(op) {
        if (op.status === 'conflict') return 'Needs a decision';
        if (op.status === 'syncing') return 'Syncing…';
        if (op.last_error) return 'Sync failed · retry scheduled';
        return root.prksOfflineRuntimeState() === 'online' ? 'Waiting to sync' : 'Offline · saved locally';
    }

    /** What the user actually changed, in their words rather than the protocol's. */
    function deletion(op, noun, unnamed) {
        const label = op.local_context && op.local_context.label;
        return label ? 'Delete ' + noun + ' "' + bounded(label) + '"' : 'Delete ' + unnamed;
    }

    function describe(op) {
        const context = op.local_context || {};
        if (op.operation === 'MARK_WORK_OPENED') {
            return 'Opened ' + ((context.recent_item && context.recent_item.title) || 'a file');
        }
        if (op.operation === 'SET_WORK_METADATA_FIELD') {
            const labels = root.PRKS_SYNCED_WORK_FIELD_LABELS || {};
            const field = op.payload.field;
            // Bounded: an Abstract may be a megabyte, and Diagnostics is a
            // status list, not a place to render -- or log -- a whole value.
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'SET_WORK_SOURCE') {
            return 'Video source = "' + bounded(payloadValue(op)) + '"';
        }
        if (op.operation === 'SET_WORK_RESEARCH_NOTE') {
            return 'Research notes = "' + bounded(payloadValue(op)) + '"';
        }
        if (op.operation === 'SET_WORK_PRIVATE_NOTE') {
            return 'Reminders = "' + bounded(payloadValue(op)) + '"';
        }
        if (root.PRKS_WORK_ROLE_OPERATION_TYPES &&
            root.PRKS_WORK_ROLE_OPERATION_TYPES.indexOf(op.operation) !== -1) {
            const who = (context.person && context.person.canonical_name) || op.payload.person_id;
            const role = op.payload.role_type;
            if (op.operation === 'REMOVE_WORK_PERSON_ROLE') return 'Unlink ' + who + ' (' + role + ')';
            if (op.operation === 'SET_WORK_PERSON_ROLE_CREDIT') {
                return 'Credit ' + who + ' (' + role + ') as "' +
                    bounded(op.payload.credit_name) + '"';
            }
            return 'Link ' + who + ' as ' + role;
        }
        if (root.PRKS_PDF_ANNOTATION_OPERATION_TYPES &&
            root.PRKS_PDF_ANNOTATION_OPERATION_TYPES.indexOf(op.operation) !== -1) {
            const annId = op.payload.annotation_id || '?';
            if (op.operation === 'DELETE_PDF_ANNOTATION') return 'Delete PDF annotation ' + annId;
            if (op.operation === 'CREATE_PDF_ANNOTATION') return 'Create PDF annotation ' + annId;
            return 'Edit PDF annotation ' + annId;
        }
        if (op.operation === 'SET_PERSON_METADATA_FIELD') {
            const labels = root.PRKS_PERSON_FIELD_LABELS || {};
            const field = op.payload.field;
            // Bounded: a Biography has no length limit, and Diagnostics is a
            // status list, not a place to render -- or log -- a whole value.
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'CREATE_PERSON') {
            const who = [op.payload.first_name, op.payload.last_name].filter(Boolean).join(' ') ||
                op.entity_id;
            return 'Create ' + who;
        }
        if (op.operation === 'CREATE_FOLDER') {
            return 'Create folder "' + bounded(op.payload.title) + '"';
        }
        if (op.operation === 'SET_FOLDER_FIELD') {
            const labels = root.PRKS_FOLDER_FIELD_LABELS || {};
            const field = op.payload.field;
            if (field === 'parent_id') {
                return op.payload.value
                    ? 'Move folder into ' + op.payload.value : 'Move folder to the top level';
            }
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'DELETE_FOLDER') {
            return deletion(op, 'folder', 'a folder');
        }
        if (op.operation === 'SET_WORK_FOLDER') {
            const where = (context.folder && context.folder.title) || op.payload.folder_id;
            return op.payload.folder_id ? 'File in ' + where : 'Remove from its folder';
        }
        if (op.operation === 'CREATE_POSITION') {
            return 'Create position "' + bounded(op.payload.name) + '"';
        }
        if (op.operation === 'SET_POSITION_FIELD') {
            const labels = root.PRKS_POSITION_FIELD_LABELS || {};
            const field = op.payload.field;
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'DELETE_POSITION') {
            return deletion(op, 'position', 'a position');
        }
        if (op.operation === 'CREATE_ARGUMENT') {
            const kind = op.payload.kind === 'stance' ? 'stance' : 'argument';
            const sources = Array.isArray(op.payload.sources) ? op.payload.sources.length : 0;
            const targets = Array.isArray(op.payload.targets) ? op.payload.targets.length : 0;
            return 'Create ' + kind + ' "' + bounded(op.payload.name) + '" with ' +
                sources + (sources === 1 ? ' source and ' : ' sources and ') +
                targets + (targets === 1 ? ' target' : ' targets');
        }
        if (op.operation === 'SET_ARGUMENT_FIELD') {
            const labels = root.PRKS_ARGUMENT_FIELD_LABELS || {};
            const field = op.payload.field;
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'SET_ARGUMENT_SOURCES') {
            const count = Array.isArray(op.payload.sources) ? op.payload.sources.length : 0;
            return 'Replace ordered source list with ' + count +
                (count === 1 ? ' source' : ' sources');
        }
        if (op.operation === 'SET_ARGUMENT_TARGETS') {
            const count = Array.isArray(op.payload.targets) ? op.payload.targets.length : 0;
            return 'Replace ordered target list with ' + count +
                (count === 1 ? ' target' : ' targets');
        }
        if (op.operation === 'DELETE_ARGUMENT') {
            return deletion(op, 'argument or stance', 'an argument or stance');
        }
        if (op.operation === 'CREATE_CONCEPT') {
            return 'Create concept "' + bounded(op.payload.name) + '"';
        }
        if (op.operation === 'SET_CONCEPT_FIELD') {
            const labels = root.PRKS_CONCEPT_FIELD_LABELS || {};
            const field = op.payload.field;
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'SET_CONCEPT_IDENTITY') {
            /* Named together, because they ARE one decision -- a rename writes
             * an alias, so reporting them apart would describe two changes the
             * user never made separately. */
            const aliases = Array.isArray(op.payload.aliases) ? op.payload.aliases.length : 0;
            return 'Name = "' + bounded(op.payload.name) + '" with ' + aliases +
                (aliases === 1 ? ' alias' : ' aliases');
        }
        if (op.operation === 'SET_CONCEPT_PARENTS') {
            const count = Array.isArray(op.payload.parent_ids) ? op.payload.parent_ids.length : 0;
            return count
                ? 'Put under ' + count + (count === 1 ? ' concept' : ' concepts')
                : 'Move concept to the top level';
        }
        if (op.operation === 'DELETE_CONCEPT') {
            return deletion(op, 'concept', 'a concept');
        }
        if (op.operation === 'CREATE_PLAYLIST') {
            return 'Create playlist "' + bounded(op.payload.title) + '"';
        }
        if (op.operation === 'SET_PLAYLIST_FIELD') {
            const labels = root.PRKS_PLAYLIST_FIELD_LABELS || {};
            const field = op.payload.field;
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'REORDER_PLAYLIST_ITEMS') {
            /* The COUNT, not the ids: an order is one decision, and listing
             * thirty video ids says nothing a user can act on. */
            const count = Array.isArray(op.payload.work_ids) ? op.payload.work_ids.length : 0;
            return 'Reorder ' + count + (count === 1 ? ' video' : ' videos') + ' in a playlist';
        }
        if (op.operation === 'DELETE_PLAYLIST') {
            return deletion(op, 'playlist', 'a playlist');
        }
        if (op.operation === 'SET_WORK_PLAYLIST') {
            const where = (context.playlist && context.playlist.title) || op.payload.playlist_id;
            return op.payload.playlist_id
                ? 'Add to ' + where : 'Remove from its playlist';
        }
        if (op.operation === 'CREATE_TAG') {
            return 'Create tag "' + bounded(op.payload.name) + '"';
        }
        if (op.operation === 'DELETE_TAG') {
            return deletion(op, 'tag', 'a tag');
        }
        if (op.operation === 'MERGE_TAG') {
            return 'Merge a tag into ' + bounded(op.payload.target_tag_id);
        }
        if (op.operation === 'CREATE_WORK') {
            return 'Create file "' + bounded(op.payload.title || 'Untitled') + '"';
        }
        if (op.operation === 'DELETE_WORK') {
            return 'Delete a file';
        }
        if (op.operation === 'DELETE_PERSON') {
            return deletion(op, 'person', 'a person');
        }
        if (op.operation === 'CREATE_PERSON_GROUP') {
            return 'Create group "' + bounded(op.payload.name) + '"';
        }
        if (op.operation === 'SET_PERSON_GROUP_FIELD') {
            const labels = root.PRKS_PERSON_GROUP_FIELD_LABELS || {};
            const field = op.payload.field;
            if (field === 'parent_id') {
                return op.payload.value
                    ? 'Move group into ' + op.payload.value : 'Move group to the top level';
            }
            return (labels[field] || field) + ' = "' + bounded(op.payload.value) + '"';
        }
        if (op.operation === 'ADD_PERSON_GROUP_MEMBER' ||
            op.operation === 'REMOVE_PERSON_GROUP_MEMBER') {
            const who = (context.person && context.person.canonical_name) ||
                op.payload.person_id;
            return (op.operation === 'ADD_PERSON_GROUP_MEMBER' ? 'Add ' : 'Remove ') +
                who + (op.operation === 'ADD_PERSON_GROUP_MEMBER' ? ' to' : ' from') +
                ' a group';
        }
        if (op.operation === 'DELETE_PERSON_GROUP') {
            return deletion(op, 'group', 'a group');
        }
        if (op.operation === 'ADD_WORK_TAG' || op.operation === 'REMOVE_WORK_TAG') {
            return (op.operation === 'ADD_WORK_TAG' ? 'Add ' : 'Remove ') +
                ((context.tag && context.tag.name) || 'Tag');
        }
        if (op.operation === 'ADD_FOLDER_TAG' || op.operation === 'REMOVE_FOLDER_TAG') {
            return (op.operation === 'ADD_FOLDER_TAG' ? 'Add ' : 'Remove ') +
                ((context.tag && context.tag.name) || 'Tag');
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
        SET_WORK_RESEARCH_NOTE: 'work-notes-state',
        SET_WORK_PRIVATE_NOTE: 'work-notes-state',
        CREATE_FOLDER: 'folder-state',
        SET_FOLDER_FIELD: 'folder-state',
        DELETE_FOLDER: 'folder-state',
        /* Reached through the Work branch, which is where a filing belongs: the
         * folder a Work is in is a field on the WORK. */
        SET_WORK_FOLDER: 'work-folder-state',
        CREATE_POSITION: 'position-state',
        SET_POSITION_FIELD: 'position-state',
        DELETE_POSITION: 'position-state',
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
        SET_PERSON_METADATA_FIELD: 'person-metadata-state',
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
        if (op.entity_type === 'person') {
            if (typeof root.prksOfflineMarkPeopleChanged === 'function') {
                root.prksOfflineMarkPeopleChanged();
            } else {
                root.prksOfflineMarkEntityChanged('person', op.entity_id);
            }
            /* The revision this edit was measured against is cached
             * separately from the profile itself, so the People domain does
             * not reach it. A discarded edit leaves the base it observed
             * stale, and the next edit would be enqueued against a revision
             * the server has already moved past. */
            root.prksOfflineMarkEntityChanged('person-metadata-state', op.entity_id);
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
        NAME_TAKEN: 'Something else already has that name.',
        TAG_MERGED: 'That tag was merged into another one.',
        WORK_MERGED: 'That file was merged into another one. Open it to make the change there.',
        PERSON_MERGED: 'That person was merged into another one. Open them to make the change there.',
        TITLE_TAKEN: 'Something here already has that name.',
        FOLDER_NOT_FOUND: 'That folder no longer exists on the server.',
        FOLDER_NOT_EMPTY: 'It still holds files, so it cannot be deleted.',
        FOLDER_HAS_SUBFOLDERS: 'It still has subfolders, so it cannot be deleted.',
        TAG_DELETED: 'That tag was deleted on the server.',
        PARENT_NOT_FOUND: 'The group it would go inside no longer exists.',
        PARENT_CYCLE: 'That would put the group inside one of its own subgroups.',
        PERSON_NOT_FOUND: 'That person no longer exists on the server.',
        PERSON_HAS_LINKS: 'They are still credited on a file, so they cannot be deleted.',
        PLAYLIST_NOT_FOUND: 'That playlist no longer exists on the server.',
        POSITION_IN_USE: 'An argument or stance still targets it, so it cannot be deleted.',
        WORK_NOT_FOUND: 'A source Work no longer exists on the server.',
        POSITION_NOT_FOUND: 'A target Position no longer exists on the server.',
        TARGET_NOT_FOUND: 'A target Argument no longer exists on the server.',
        INVALID_VERDICT: 'A selected verdict is not available on the server.',
        ARGUMENT_CYCLE: 'Those targets would create a response cycle.',
        ARGUMENT_IN_USE: 'It is still referenced in research notes, so it cannot be deleted.',
        ARGUMENT_TARGETED: 'Another Argument still targets it, so it cannot be deleted.',
        CONCEPT_EXISTS: 'Another concept already has that name or alias.',
        AMBIGUOUS_CONCEPT: 'More than one concept matches that name.',
        ALIAS_CONFLICT: 'That search key already belongs to another concept.',
        CONCEPT_CYCLE: 'That would put the concept inside one of its own subconcepts.',
        CONCEPT_IN_USE: 'It is still referenced in research notes, so it cannot be deleted.',
        ENTITY_NOT_FOUND: 'It no longer exists on the server.',
        INVALID_ENVELOPE: 'The server does not accept one of its values. A name or text may be too long.',
    });

    /* A code shared by families needs each family's words. */
    const FAMILY_REFUSALS = Object.freeze({
        concept: Object.freeze({ PARENT_NOT_FOUND: 'A concept it would go under no longer exists.' }),
        folder: Object.freeze({
            PARENT_NOT_FOUND: 'The folder it would go inside no longer exists.',
            PARENT_CYCLE: 'That would put the folder inside one of its own subfolders.',
        }),
    });

    function conflictDetail(op) {
        const result = op.server_result || {};
        /* Named, not left blank. This operation never reached the server at
         * all, so there is no "server currently has" to report -- and a bare
         * "Needs a decision" with no reason is exactly the stranded state the
         * dependency walk exists to prevent the user from being left in. */
        if (result.code === 'DEPENDENCY_FAILED') {
            return ' It was waiting on another change that could not be saved.';
        }
        /* Named per code. A group refused because its name is taken and one
         * refused because its parent would make a cycle are different problems
         * with different fixes, and "Needs a decision" is neither of them. */
        const family = FAMILY_REFUSALS[op.entity_type];
        if (family && family[result.code]) return ' ' + family[result.code];
        if (NAMED_REFUSALS[result.code]) return ' ' + NAMED_REFUSALS[result.code];
        /* An order carries no "current value" to report -- a long playlist's
         * ids would not fit the durable result -- so it says what actually
         * happened instead of leaving a bare "Needs a decision". */
        if (op.operation === 'REORDER_PLAYLIST_ITEMS') {
            return ' This playlist was reordered somewhere else, so there are two'
                + ' orders and only one can stand.';
        }
        /* The hierarchy carries no "current value" either -- a deep one's ids
         * would not fit the durable result -- so it says what happened. */
        if (op.operation === 'SET_CONCEPT_PARENTS') {
            return ' This concept was reparented somewhere else, so there are two'
                + ' hierarchies and only one can stand.';
        }
        if (op.operation === 'SET_ARGUMENT_SOURCES' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' Its ordered source list changed somewhere else; server revision is ' +
                String(result.current_revision) + '.';
        }
        if (op.operation === 'SET_ARGUMENT_TARGETS' &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            return ' Its ordered Position-and-Argument target list changed somewhere else; server revision is ' +
                String(result.current_revision) + '.';
        }
        if ((op.operation === 'SET_WORK_RESEARCH_NOTE' || op.operation === 'SET_WORK_PRIVATE_NOTE') &&
            (result.code === 'REVISION_CONFLICT' || result.code === 'FUTURE_REVISION')) {
            const label = op.operation === 'SET_WORK_RESEARCH_NOTE' ? 'Research notes' : 'Reminders';
            return ' ' + label + ' changed somewhere else; server revision is ' +
                String(result.current_revision) + ' (' +
                String(result.current_bytes) + ' bytes).';
        }
        if (typeof result.current_state === 'boolean' &&
            typeof result.current_value !== 'string') {
            return result.current_state
                ? ' The server already has this relationship.'
                : ' The server does not have this relationship.';
        }
        if (typeof result.current_preview === 'string') {
            return ' Server currently has "' + bounded(result.current_preview) + '" (' +
                Math.ceil((result.current_bytes || 0) / 1024) + ' KB).';
        }
        if (typeof result.current_value !== 'string') return '';
        return ' Server currently has "' + bounded(result.current_value) + '".';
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
    async function renderRestored(section, host) {
        if (typeof root.prksSync.store.listRestored !== 'function') return;
        const restored = await root.prksSync.store.listRestored();
        // Read before a sign-out completed after it: shown to no one.
        if (scopeRetired() || !restored.length) return;
        const heading = document.createElement('p');
        heading.dataset.prksRole = 'restored-changes-heading';
        heading.textContent = 'Unsent changes from before this library was restored (' + restored.length +
            '). They will not be sent. Copy what you want to keep, then discard them.';
        section.appendChild(heading);
        for (const op of restored) {
            const row = document.createElement('p');
            row.dataset.prksRole = 'restored-change';
            row.dataset.opId = op.op_id;
            row.appendChild(document.createTextNode(describe(op) + ' · ' + op.entity_id + sizeNote(op) + ' '));
            const copy = document.createElement('button');
            copy.type = 'button';
            copy.className = 'prks-btn prks-btn--secondary prks-btn--sm';
            copy.textContent = 'Copy text';
            copy.onclick = async () => {
                if (scopeRetired()) {
                    row.remove();
                    return;
                }
                try {
                    await root.prksCopyTextToClipboard(copyableText(op));
                    copy.textContent = 'Copied';
                } catch (_) {
                    copy.textContent = 'Could not copy; retry';
                }
            };
            const discard = document.createElement('button');
            discard.type = 'button';
            discard.className = 'prks-btn prks-btn--secondary prks-btn--sm';
            discard.textContent = 'Discard';
            discard.onclick = async () => {
                // This row may be the only copy of what was typed: never on one click.
                const confirmed = typeof root.prksConfirmDestructive === 'function' && await root.prksConfirmDestructive({
                    title: 'Discard this change?',
                    message: 'It was made before this library was restored and was never sent. Discarding removes ' +
                        'it from this browser for good. Copy its text first if you want to keep it.',
                    confirmLabel: 'Discard change',
                });
                if (!confirmed) return;
                discard.disabled = true;
                try {
                    await root.prksSync.store.discardRestored(op.op_id);
                    await root.prksRenderSyncDiagnostics(host);
                } catch (_) {
                    discard.disabled = false;
                    discard.textContent = 'Could not discard; retry';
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

    root.prksRenderSyncDiagnostics = async host => {
        let section = host.parentElement.querySelector('[data-sync-diagnostics]');
        if (!section) {
            section = document.createElement('div');
            section.dataset.syncDiagnostics = '';
            host.after(section);
        }
        section.replaceChildren();
        clearOnRetire();
        if (scopeRetired()) return;
        const operations = (await root.prksSync.store.listOperations())
            .filter(op => op.status !== 'acknowledged');
        if (scopeRetired()) return;
        for (const op of operations) {
            const row = document.createElement('p');
            const link = document.createElement('a');
            link.href = op.entity_type === 'folder'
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
                    role: 'merged-change-target', label: 'Open the file it was merged into' }
                : result && result.code === 'PERSON_MERGED' && result.target_person_id
                    ? { href: '#/people/' + encodeURIComponent(result.target_person_id), noun: 'person',
                        role: 'merged-person-target', label: 'Open the person it was merged into' }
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
                copy.textContent = 'Copy text';
                copy.onclick = async () => {
                    if (scopeRetired()) {
                        row.remove();
                        return;
                    }
                    try {
                        await root.prksCopyTextToClipboard(copyableText(op));
                        copy.textContent = 'Copied';
                    } catch (_) {
                        copy.textContent = 'Could not copy; retry';
                    }
                };
                row.append(kept, document.createTextNode(' '), copy, document.createTextNode(' '));
            }
            if (op.status === 'conflict') {
                const discard = document.createElement('button');
                discard.type = 'button';
                discard.className = 'prks-btn prks-btn--secondary prks-btn--sm';
                discard.textContent = 'Discard local change';
                discard.onclick = async () => {
                    if (merged) {
                        const confirmed = typeof root.prksConfirmDestructive === 'function' &&
                            await root.prksConfirmDestructive({
                                title: 'Discard this change?',
                                message: 'Its ' + merged.noun + ' was merged into another one, so the change ' +
                                    'was not saved. Discarding removes it from this browser for good. Copy its ' +
                                    'text first if you want to make the change on the ' + merged.noun +
                                    ' that was kept.',
                                confirmLabel: 'Discard change',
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
                        discard.textContent = 'Could not discard; retry';
                    }
                };
                row.appendChild(discard);
            }
            section.appendChild(row);
        }
        await renderRestored(section, host);
    };
})(typeof window === 'undefined' ? globalThis : window);
