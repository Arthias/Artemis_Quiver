import { useTranslation } from "react-i18next";
import type { FlowScoreOverride } from "../../services/flowBridge";

/** "Rescored by <model> · local 40" when a stronger model, over Flow's MCP,
 * replaced the local scorer's verdict (Flow PATCH /api/jobs/{id}/score). */
export function ScoreOverrideNote({ override }: { override?: FlowScoreOverride | null }) {
  const { t } = useTranslation();
  if (!override) return null;
  const local = override.previous.score;
  return (
    <p className="text-[11px] text-violet-700 dark:text-violet-400 truncate" title={override.previous.rationale ?? undefined}>
      {local == null ? t("flow.rescoredBy", { by: override.by }) : t("flow.rescoredByLocal", { by: override.by, score: Math.round(local) })}
    </p>
  );
}
