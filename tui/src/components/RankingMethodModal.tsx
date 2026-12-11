import { useEffect, useState } from "react";

import { useKeyboard } from "@opentui/react";

import { cleanText } from "../helpers/profile-picker.js";
import type { RankingMethod } from "../helpers/profile-search.js";
import { useController } from "../hooks/use-marmot.js";
import { ModalOverlay, theme } from "./primitives.js";

/** How many methods are listed at once. */
const ROWS = 4;

type Loaded =
  | { state: "loading" }
  | { state: "ready"; methods: RankingMethod[] }
  | { state: "failed" };

/**
 * Chooses how the configured Open Ranking service ranks the people it finds.
 * A service publishes its methods with its default first; Enter saves the
 * highlighted one and Esc keeps whatever was saved. Until a method is picked,
 * or when the service doesn't offer the saved one, it ranks by its default.
 */
export function RankingMethodModal(props: {
  onSave: () => void;
  onCancel: () => void;
}) {
  const controller = useController();
  const { profileSearch } = controller;
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });

  // Drop an answer that arrives after the dialog closed.
  useEffect(() => {
    let current = true;
    profileSearch.methods().then(
      (methods) => {
        if (current) setLoaded({ state: "ready", methods });
      },
      () => {
        if (current) setLoaded({ state: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [profileSearch]);

  const methods = loaded.state === "ready" ? loaded.methods : [];
  const saved = methods.findIndex(
    (method) => method.id === profileSearch.method,
  );
  // A saved method the service no longer offers. Unknown until it answers.
  const unknown =
    loaded.state === "ready" && profileSearch.method !== "" && saved === -1;
  // Until the user moves, the highlighted method is the saved one, or the
  // service's default when it doesn't offer that.
  const [cursor, setCursor] = useState<number>();
  const index = Math.max(0, Math.min(cursor ?? saved, methods.length - 1));
  const first = Math.min(
    Math.max(0, index - 1),
    Math.max(0, methods.length - ROWS),
  );

  const pick = (method: RankingMethod) => {
    controller.profileSearch.chooseMethod(method.id);
    controller.log(`Ranking people by ${cleanText(method.name || method.id)}`);
    props.onSave();
  };

  useKeyboard((key) => {
    if (key.name === "escape") return props.onCancel();
    if (key.name === "down") {
      return setCursor(Math.min(index + 1, methods.length - 1));
    }
    if (key.name === "up") return setCursor(Math.max(0, index - 1));
    if (key.name === "return" || key.name === "enter") {
      const method = methods[index];
      if (method) pick(method);
    }
  });

  return (
    <ModalOverlay
      title="Ranking method"
      width={72}
      footer="↑↓ choose · enter save · esc keep the saved method"
    >
      <text fg={theme.text}>
        How should this service rank the people it finds?
      </text>
      <text fg={theme.muted}>{profileSearch.providerUrl}</text>
      {loaded.state === "loading" ? (
        <text fg={theme.muted}>Asking the service for its methods…</text>
      ) : null}
      {loaded.state === "failed" ? (
        <>
          <text fg={theme.error}>Couldn't load this service's methods.</text>
          <text fg={theme.muted}>
            {profileSearch.method
              ? `Searches rank by its default instead of “${cleanText(profileSearch.method, 40)}” until you pick one.`
              : "Searches rank by its default method. Check the address with /ranking, or try again later."}
          </text>
        </>
      ) : null}
      {loaded.state === "ready" && methods.length === 0 ? (
        <text fg={theme.warn}>
          This service publishes no method for searching people.
        </text>
      ) : null}
      {unknown ? (
        <text fg={theme.warn}>
          {`“${cleanText(profileSearch.method, 40)}” isn't offered by this service, so it ranks by its default.`}
        </text>
      ) : null}
      <box flexDirection="column" marginTop={1}>
        {methods.slice(first, first + ROWS).map((method, offset) => {
          const row = first + offset;
          const active = row === index;
          return (
            <box
              key={method.id}
              flexDirection="column"
              onMouseDown={() => pick(method)}
              backgroundColor={active ? theme.selectionBg : undefined}
            >
              <text>
                <span fg={theme.accent}>{active ? " › " : "   "}</span>
                <span fg={active ? theme.text : theme.muted}>
                  {cleanText(method.name || method.id, 36).padEnd(36)}
                </span>
                <span fg={theme.dim}>
                  {`${row === 0 ? "  default" : ""}${method.pov ? "  personalized" : ""}`}
                </span>
              </text>
              {method.description ? (
                <text fg={theme.dim}>
                  {`     ${cleanText(method.description, 58)}`}
                </text>
              ) : null}
            </box>
          );
        })}
      </box>
      {methods.some((method) => method.pov) ? (
        <text fg={theme.dim}>
          A personalized method sends your public key to the service.
        </text>
      ) : null}
    </ModalOverlay>
  );
}
