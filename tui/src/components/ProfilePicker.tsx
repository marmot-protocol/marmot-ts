import { useEffect, useState } from "react";

import { useKeyboard } from "@opentui/react";
import type { Profile } from "applesauce-common/casts";
import { npubEncode } from "applesauce-core/helpers/pointers";

import {
  mergeCandidates,
  memberMatches,
  pickerSubmit,
  profileLabel,
  searchTerm,
  searchStatus,
  type ProfileCandidate,
  type Search,
} from "../helpers/profile-picker.js";
import { useListSelection } from "../hooks/use-list-selection.js";
import { useController } from "../hooks/use-marmot.js";
import { useProfiles } from "../hooks/use-profile.js";
import { npubShort } from "../marmot/format.js";
import { ModalOverlay, theme } from "./primitives.js";

/** How many candidates are listed at once. */
const ROWS = 6;

/**
 * Finds a person to invite or mention.
 *
 * For a mention, members of this chat who match what's typed come first and
 * the cursor starts on the first of them; people the configured Open Ranking
 * service ranks follow. For an invite, people who can be invited come first,
 * in rank order, and members of this chat sit at the end, marked "in this
 * chat": they are listed so the user sees who is already in, and can't be
 * chosen.
 *
 * Each row names its person by NIP-05, else by name, else by a short npub;
 * rows that would read the same also show part of their npub, and the footer
 * always shows the highlighted person's full npub. Profile text comes from
 * strangers, so it is cleaned and cut before it is shown.
 *
 * Opening with a query searches for it at once. Typing a new name and
 * pressing Enter searches for that. Enter otherwise takes what is on screen:
 * a typed npub, hex key or (to invite) `name@domain`, or else the highlighted
 * candidate. Esc changes nothing.
 */
export function ProfilePicker(props: {
  /** `invite` also accepts `name@domain`; `mention` takes keys only. */
  mode: "invite" | "mention";
  title: string;
  /** Pubkeys of everyone in the chat. */
  members: readonly string[];
  /** Text the picker opens with: a command's argument, or a typed `@name`. */
  initialQuery: string;
  /** Receives a hex pubkey, or a NIP-05 identifier when inviting. */
  onChoose: (target: string) => void;
  onCancel: () => void;
}) {
  const controller = useController();
  const { profileSearch } = controller;
  const invite = props.mode === "invite";
  const [query, setQuery] = useState(props.initialQuery);
  const [search, setSearch] = useState<Search>(() => {
    const term = searchTerm(props.initialQuery, invite);
    return term === null ? { state: "idle" } : { state: "loading", term };
  });
  // Why Enter did nothing, shown until the text or the cursor moves.
  const [note, setNote] = useState("");

  // Members change their profiles. Ask the relays again for ones that are
  // an hour old or more, so the names here don't go stale.
  const memberList = props.members.join(",");
  useEffect(() => {
    controller.refreshProfiles(props.members);
    // Only the chat's membership matters, not a new array of the same members.
    // eslint-disable-line react-hooks/exhaustive-deps
  }, [controller, memberList]);

  useEffect(() => {
    if (search.state !== "loading") return;
    // Drop a result that arrives after the picker closed, or for a search
    // that has been replaced.
    let current = true;
    const { term } = search;
    profileSearch.search(term).then(
      (ranked) => {
        if (current) setSearch({ state: "done", term, ranked });
      },
      () => {
        if (current) setSearch({ state: "failed", term });
      },
    );
    return () => {
      current = false;
    };
  }, [profileSearch, search]);

  const term = query.trim();
  const members = props.members;
  // Results are only shown for the text they were found for.
  const ranked =
    search.state === "done" && search.term === term ? search.ranked : [];
  // Ranked people's profiles load the way members' do: through the app's
  // event store and its loader.
  const profiles = useProfiles([...new Set([...members, ...ranked])]);
  const matches = memberMatches(members, profiles, term);
  const candidates = mergeCandidates({ ranked, matches, members, invite });
  const { index, move, set } = useListSelection(candidates.length);
  const selected = candidates[index];
  const status = searchStatus({
    providerUrl: profileSearch.providerUrl,
    search,
    term,
  });

  /** Chooses a row. Someone already in the chat can't be invited. */
  const choose = (candidate: ProfileCandidate) => {
    if (invite && candidate.member) {
      setNote(
        `${profileLabel(profiles.get(candidate.pubkey), candidate.pubkey)} is already in this chat.`,
      );
      return;
    }
    props.onChoose(candidate.pubkey);
  };

  const submit = (text: string) => {
    const action = pickerSubmit({
      text,
      invite,
      candidates,
      index,
      searchable: Boolean(profileSearch.providerUrl),
      searched: search.state !== "idle" && search.term === text.trim(),
    });
    if (action?.type === "choose") return props.onChoose(action.target);
    if (action?.type === "in-chat") {
      return choose({ pubkey: action.pubkey, source: "member", member: true });
    }
    if (action?.type === "search") {
      return setSearch({ state: "loading", term: action.term });
    }
  };

  useKeyboard((key) => {
    if (key.name === "escape") return props.onCancel();
    if (key.name === "down" || key.name === "up") {
      move(key.name === "down" ? 1 : -1);
      return setNote("");
    }
  });

  return (
    <ModalOverlay
      title={props.title}
      width={72}
      footer={
        <>
          <span>{selected ? npubEncode(selected.pubkey) : " "}</span>
          <br />
          <span>↑↓ choose · enter searches, then selects · esc cancel</span>
        </>
      }
    >
      <text fg={theme.text}>
        {invite
          ? "Who would you like to invite?"
          : "Who would you like to mention? Mentioning never invites."}
      </text>
      <box
        border
        borderStyle="rounded"
        borderColor={theme.accent}
        paddingX={1}
        height={3}
        marginTop={1}
      >
        <input
          focused
          value={props.initialQuery}
          placeholder={
            invite ? "name, npub1… or name@domain" : "name or npub1…"
          }
          onInput={(value: string) => {
            setQuery(value);
            set(0);
            setNote("");
          }}
          // OpenTUI's <input> type intersects the renderable onSubmit(event)
          // with the React onSubmit(value: string); at runtime we get a string.
          onSubmit={submit as any}
        />
      </box>
      <text fg={note ? theme.warn : status.error ? theme.error : theme.muted}>
        {note || status.text}
      </text>
      <CandidateList
        candidates={candidates}
        profiles={profiles}
        invite={invite}
        index={index}
        onChoose={choose}
      />
    </ModalOverlay>
  );
}

/** The candidates around the highlighted one; the rest scroll into view. */
function CandidateList(props: {
  candidates: ProfileCandidate[];
  profiles: ReadonlyMap<string, Profile>;
  /** True when inviting, which marks members as already in the chat. */
  invite: boolean;
  index: number;
  onChoose: (candidate: ProfileCandidate) => void;
}) {
  const labels = props.candidates.map(({ pubkey }) =>
    profileLabel(props.profiles.get(pubkey), pubkey),
  );
  // Two people can share a NIP-05, or have no name at all. Rows that would
  // read the same show part of their npub to stay tellable apart.
  const shared = new Set(
    labels.filter((label, i) => labels.indexOf(label) !== i),
  );
  const first = Math.min(
    Math.max(0, props.index - 2),
    Math.max(0, props.candidates.length - ROWS),
  );
  return (
    <box flexDirection="column" marginTop={1}>
      {props.candidates.slice(first, first + ROWS).map((candidate, offset) => {
        const row = first + offset;
        return (
          <CandidateRow
            key={candidate.pubkey}
            candidate={candidate}
            label={labels[row] ?? ""}
            npub={shared.has(labels[row] ?? "")}
            invite={props.invite}
            selected={row === props.index}
            onChoose={() => props.onChoose(candidate)}
          />
        );
      })}
    </box>
  );
}

function CandidateRow(props: {
  candidate: ProfileCandidate;
  label: string;
  /** True when another row reads the same, so this one shows its npub. */
  npub: boolean;
  /** True when inviting, which marks members as already in the chat. */
  invite: boolean;
  selected: boolean;
  onChoose: () => void;
}) {
  const { candidate } = props;
  const badge = candidate.member
    ? props.invite
      ? "in this chat"
      : "member"
    : "ranked";
  return (
    <text
      onMouseDown={props.onChoose}
      bg={props.selected ? theme.selectionBg : undefined}
    >
      <span fg={theme.accent}>{props.selected ? " › " : "   "}</span>
      <span fg={props.selected ? theme.text : theme.muted}>
        {props.label.padEnd(32)}
      </span>
      {props.npub ? (
        <span fg={theme.dim}>{` ${npubShort(candidate.pubkey, 16)}`}</span>
      ) : null}
      <span fg={candidate.member ? theme.highlight : theme.dim}>
        {`  ${badge}`}
      </span>
    </text>
  );
}
