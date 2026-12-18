import { useTranslation } from "react-i18next";
import type { SparkSnapshot } from "../../api/types";
import { LlmModelsPanel } from "../SparkPage/LlmModelsPanel";
import "../../styles/spark.css";
import "../../styles/models.css";

/** Units that can carry model launchers: Windows PCs and NAS units have none. */
export function hasModelLaunchers(spark: SparkSnapshot): boolean {
  return spark.platform !== "windows" && spark.kind !== "nas";
}

/**
 * Models: one launcher panel per unit, in fleet order. Each panel is the same one the unit's page used to
 * carry (start.sh / stop.sh scripts, or an agent Mac's runtime profiles), titled with the unit's name.
 */
export function ModelsPage({ sparks }: { sparks: SparkSnapshot[] }) {
  const { t } = useTranslation("hardware");
  const units = sparks.filter(hasModelLaunchers);
  return (
    <div className="sp mp">
      <header className="page-head">
        <div>
          <h1>{t("models.models")}</h1>
          <p className="page-head__sub">{t("models.pageDescription")}</p>
        </div>
      </header>
      {units.length === 0 ? (
        <section className="panel mp-empty" role="status">
          <p>{t("models.pageEmpty")}</p>
        </section>
      ) : (
        <div className="mp-grid">
          {units.map((s) => (
            <LlmModelsPanel key={s.id} spark={s} title={s.name} />
          ))}
        </div>
      )}
    </div>
  );
}
