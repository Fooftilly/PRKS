import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import diagnosticsSource from "../../../../frontend/js/sync-diagnostics.js?raw";
import RefusedChangesNotice from "./RefusedChangesNotice.vue";
import { refusedForRoute, type RefusedOperation } from "./select";

function op(
  operation: string,
  entityId: string,
  status: string,
  payload: Record<string, unknown> = {},
  code = "INVALID_ENVELOPE",
): RefusedOperation & { entity_type: string; server_result: { code: string } } {
  const entityType = operation
    .replace(/^(CREATE|DELETE)_/, "")
    .toLowerCase()
    .replace("person_group", "person-group");
  return {
    op_id: operation + ":" + entityId,
    operation,
    entity_id: entityId,
    entity_type: entityType,
    status,
    payload,
    server_result: { code },
  };
}

describe("refusedForRoute", () => {
  const ops = [
    op(
      "CREATE_FOLDER",
      "F-new",
      "conflict",
      { title: "Child", parent_id: "F-1" },
      "PARENT_NOT_FOUND",
    ),
    op("CREATE_FOLDER", "F-other", "conflict", {
      title: "Elsewhere",
      parent_id: "F-2",
    }),
    op("CREATE_FOLDER", "F-waiting", "pending", { title: "Waiting" }),
    op("DELETE_FOLDER", "F-1", "conflict", {}, "FOLDER_NOT_EMPTY"),
    op("CREATE_PERSON", "P-1", "conflict", {
      first_name: "Jane",
      last_name: "Doe",
    }),
    op("CREATE_TAG", "T-1", "conflict", { name: "Ethics" }, "NAME_TAKEN"),
  ];
  const ids = (hash: string) =>
    refusedForRoute(hash, ops).map((row) => row.op_id);

  it("names a refused move on the page of its Work only", () => {
    const moves = [
      op("SET_WORK_FOLDER", "W-1", "conflict", { folder_id: "F-1" }),
      op("SET_WORK_PLAYLIST", "W-1", "conflict", { playlist_id: "PL-1" }),
      op("SET_WORK_PLAYLIST", "W-1", "pending", { playlist_id: "PL-2" }),
      op("SET_WORK_FOLDER", "W-2", "conflict", { folder_id: "F-1" }),
    ];
    expect(refusedForRoute("#/works/W-1", moves)).toEqual(moves.slice(0, 2));
    expect(refusedForRoute("#/folders", moves)).toEqual([]);
  });

  it("lists every refused create and delete of the family on its index page", () => {
    expect(ids("#/folders")).toEqual([
      "CREATE_FOLDER:F-new",
      "CREATE_FOLDER:F-other",
      "DELETE_FOLDER:F-1",
    ]);
    expect(ids("#/tags")).toEqual(["CREATE_TAG:T-1"]);
    expect(ids("#/people")).toEqual(["CREATE_PERSON:P-1"]);
  });

  it("names, on a detail page, the entity itself and what was refused inside it", () => {
    expect(ids("#/folders/F-1")).toEqual([
      "CREATE_FOLDER:F-new",
      "DELETE_FOLDER:F-1",
    ]);
    expect(ids("#/people/P-1")).toEqual(["CREATE_PERSON:P-1"]);
    expect(ids("#/people/P-2")).toEqual([]);
  });

  it("names a refused edit on its family's pages, and only a refused one", () => {
    const renames = [
      op("SET_CONCEPT_IDENTITY", "C-1", "conflict", { name: "Taken", aliases: [] }, "CONCEPT_EXISTS"),
      op("SET_CONCEPT_PARENTS", "C-3", "conflict", { parent_ids: ["C-1"] }, "CONCEPT_CYCLE"),
      op("SET_CONCEPT_IDENTITY", "C-2", "conflict", { name: "Moved", aliases: [] }, "REVISION_CONFLICT"),
      op("SET_PERSON_GROUP_FIELD", "PG-1", "conflict", { field: "name", value: "Taken" }, "NAME_TAKEN"),
    ];
    const refused = (row: RefusedOperation) =>
      (row.server_result as { code?: string } | null | undefined)?.code !== "REVISION_CONFLICT";
    const named = (hash: string) =>
      refusedForRoute(hash, renames, refused).map((row) => row.op_id);
    expect(named("#/concepts")).toEqual(["SET_CONCEPT_IDENTITY:C-1", "SET_CONCEPT_PARENTS:C-3"]);
    expect(named("#/concepts/C-3")).toEqual(["SET_CONCEPT_PARENTS:C-3"]);
    expect(named("#/concepts/C-1")).toEqual(["SET_CONCEPT_IDENTITY:C-1"]);
    expect(named("#/concepts/C-2")).toEqual([]);
    expect(named("#/people/groups/PG-1")).toEqual(["SET_PERSON_GROUP_FIELD:PG-1"]);
    expect(named("#/tags")).toEqual([]);
  });

  it("names nothing on a page of another family", () => {
    expect(ids("#/playlists")).toEqual([]);
    expect(ids("#/works/W-1")).toEqual([]);
  });
});

interface SyncWindow {
  prksSync?: unknown;
  prksRefusedChange?: unknown;
  openModal?: unknown;
}

describe("RefusedChangesNotice", () => {
  const w = window as unknown as SyncWindow;
  let rows: RefusedOperation[];
  let listener: (() => void) | null;

  beforeEach(() => {
    new Function(diagnosticsSource)();
    rows = [];
    listener = null;
    w.prksSync = {
      store: { listOperations: async () => rows.slice() },
      subscribe: (fn: () => void) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
    };
  });

  afterEach(() => {
    delete w.prksSync;
    delete w.prksRefusedChange;
    delete w.openModal;
  });

  it("says a create was not saved, and why, once the server refuses it", async () => {
    const child = op(
      "CREATE_FOLDER",
      "F-new",
      "pending",
      { title: "Child", parent_id: "F-1" },
      "PARENT_NOT_FOUND",
    );
    rows = [child];
    const wrapper = mount(RefusedChangesNotice, {
      props: { route: "#/folders/F-1" },
    });
    await flushPromises();
    const region = wrapper.get('[data-prks-role="refused-changes"]');
    expect(region.attributes("aria-live")).toBe("polite");
    expect(region.find("p").exists()).toBe(false);

    rows = [{ ...child, status: "conflict" }];
    listener?.();
    await flushPromises();
    const line = wrapper.get('[data-prks-role="refused-change"]');
    expect(line.classes()).toContain("prks-inline-message--error");
    expect(line.get(".prks-status--danger").text()).toBe("Not saved");
    expect(line.text()).toContain(
      'Create folder "Child". The folder it would go inside no longer exists.',
    );

    rows = [];
    listener?.();
    await flushPromises();
    expect(wrapper.find('[data-prks-role="refused-change"]').exists()).toBe(
      false,
    );
  });

  it("names each refused delete of one family and reason on the index page", async () => {
    const refused = (id: string, label?: string) => ({
      ...op("DELETE_FOLDER", id, "conflict", {}, "FOLDER_NOT_EMPTY"),
      local_context: label ? { label } : null,
    });
    rows = [
      refused("F-1", "Archive"),
      refused("F-2", "Drafts"),
      refused("F-3"),
    ];
    const wrapper = mount(RefusedChangesNotice, {
      props: { route: "#/folders" },
    });
    await flushPromises();
    expect(
      wrapper
        .findAll('[data-prks-role="refused-change"]')
        .map((line) => line.text().replace(/\s+/g, " ")),
    ).toEqual([
      'Not saved Delete folder "Archive". It still holds files, so it cannot be deleted.',
      'Not saved Delete folder "Drafts". It still holds files, so it cannot be deleted.',
      "Not saved Delete a folder F-3. It still holds files, so it cannot be deleted.",
    ]);
  });

  it("shows three and counts the rest, and opens Diagnostics", async () => {
    rows = ["A", "B", "C", "D", "E"].map((name) =>
      op("CREATE_TAG", "T-" + name, "conflict", { name }, "NAME_TAKEN"),
    );
    const openModal = vi.fn();
    w.openModal = openModal;
    const wrapper = mount(RefusedChangesNotice, { props: { route: "#/tags" } });
    await flushPromises();
    expect(wrapper.findAll('[data-prks-role="refused-change"]')).toHaveLength(
      3,
    );
    expect(wrapper.text()).toContain("2 more changes were not saved.");
    await wrapper
      .get('[data-prks-role="refused-changes-review"]')
      .trigger("click");
    expect(openModal).toHaveBeenCalledWith("settings-modal");
  });

  it("reads again when the pane goes to another page", async () => {
    rows = [op("CREATE_PLAYLIST", "L-1", "conflict", { title: "Lectures" })];
    const wrapper = mount(RefusedChangesNotice, {
      props: { route: "#/folders" },
    });
    await flushPromises();
    expect(wrapper.find('[data-prks-role="refused-change"]').exists()).toBe(
      false,
    );
    await wrapper.setProps({ route: "#/playlists/L-1" });
    await flushPromises();
    expect(wrapper.get('[data-prks-role="refused-change"]').text()).toContain(
      'Create playlist "Lectures"',
    );
  });
});
