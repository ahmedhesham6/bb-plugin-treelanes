import { experimental_THREAD_ACTION_GROUPS as GROUPS, useRpc, type PluginAppBuilder, type PluginThreadActionRegistration, type PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { captainRpc, CaptainSummary } from "./captain-contract";
import { useCaptain, useCaptains } from "./captain-data";
import { CaptainDialog, openCaptainDialog } from "./captain-dialog";
import { CaptainDocuments } from "./captain-documents";
import { NeedsYouBanner } from "./captain-needs-you";
import { CaptainOverview } from "./captain-pane";
import { CaptainTalk } from "./captain-talk";
import { errorText } from "./team-talk";

function useMenuData() {
  const { captains, refresh } = useCaptains();
  return { captains, refresh, rpc: useRpc<typeof captainRpc>() };
}
type MenuData = ReturnType<typeof useMenuData>;
const isCrew = ({ id, environment }: PluginThreadActionTarget, captains: CaptainSummary[]) =>
  captains.some(captain => captain.crew.some(item => item.threadId === id || item.kind === "card" && environment !== null && item.environmentId === environment.id));
const captainAction = (action: Pick<PluginThreadActionRegistration<MenuData>, "id" | "title" | "icon" | "order">, item: (captain: CaptainSummary, data: MenuData) => ReturnType<PluginThreadActionRegistration<MenuData>["item"]>): PluginThreadActionRegistration<MenuData> => ({
  ...action, group: GROUPS.organize, useData: useMenuData,
  item: ({ thread, data }) => { const captain = data.captains?.find(each => each.threadId === thread.id); return captain ? item(captain, data) : null; },
});

/** Everything that bb shows of Captains, except their section in the sidebar list. */
export function registerCaptains(app: PluginAppBuilder) {
  // bb draws a fixed tab as an icon, so each has its own.
  for (const tab of [
    { id: "captain-overview", title: "Overview", icon: "LayoutList", component: CaptainOverview },
    { id: "captain-talk", title: "Talk", icon: "MessageSquare", component: CaptainTalk },
    { id: "captain-documents", title: "Plan and rules", icon: "FileText", component: CaptainDocuments },
  ]) app.slots.experimental_tab({ ...tab, context: { kind: "thread" }, availability: "fixed", layout: "flush", useVisible: ({ threadId }) => Boolean(useCaptain(threadId).captain) });
  app.composer.customize({ id: "captain", scopes: ["thread"], banners: [{ id: "needs-you", chrome: "bare", component: NeedsYouBanner }] });
  app.slots.experimental_appOverlay({ id: "captain-dialog", component: CaptainDialog });
  app.commands.register({ id: "new-captain", title: "New Captain", run: ({ projectId }) => openCaptainDialog({ kind: "new", projectId }) });
  app.slots.experimental_threadAction<MenuData>({
    id: "turn-into-captain", title: "Turn into a Captain", icon: "Bot", group: GROUPS.organize, useData: useMenuData,
    item: ({ thread, data: { captains } }) => !captains || thread.archivedAt || isCrew(thread, captains) || captains.some(captain => captain.threadId === thread.id) ? null
      : { label: "Turn into a Captain", icon: "Bot", run: () => openCaptainDialog({ kind: "become", threadId: thread.id }) },
  });
  app.slots.experimental_threadAction(captainAction({ id: "pause-captain", title: "Pause or resume Captain", icon: "Clock", order: 1 }, ({ id, paused }, { rpc, refresh }) => ({
    label: paused ? "Resume Captain" : "Pause Captain", icon: paused ? "Play" : "Clock",
    run: async () => {
      try { await rpc.call("updateCaptain", { captainId: id, paused: !paused }); await refresh(); }
      catch (error) { toast.error(`Could not ${paused ? "resume" : "pause"} the Captain: ${errorText(error)}`); }
    },
  })));
  app.slots.experimental_threadAction(captainAction({ id: "end-captain", title: "Turn back into a thread", icon: "RotateCcw", order: 2 }, ({ id, name }) => ({
    label: "Turn back into a thread", icon: "RotateCcw", run: () => openCaptainDialog({ kind: "end", id, name }),
  })));
}
