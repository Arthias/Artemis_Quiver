import { useTranslation } from "react-i18next";
import type { FlowRepost } from "../../services/flowBridge";

/** "Found again" / "Reposted, you dismissed/applied on …" for a job Flow linked
 * to an earlier copy with the same text (Flow app/pipeline/reposts.py). */
export function RepostNote({ repost }: { repost?: FlowRepost | null }) {
  const { t } = useTranslation();
  if (!repost) return null;
  const date = new Date(repost.prior === "seen" ? repost.first_seen : repost.prior_at).toLocaleDateString();
  return (
    <p className="text-[11px] text-sky-700 dark:text-sky-400 truncate">
      {t(`flow.repost_${repost.prior}`, { date })}
      {repost.copies > 1 ? ` (${t("flow.repostCopies", { count: repost.copies })})` : ""}
    </p>
  );
}
