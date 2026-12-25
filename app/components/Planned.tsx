import { Chest, PageTitle, PreviewNote } from "./game";
import { Card } from "./ui";

/**
 * A section that isn't built yet: title, the PreviewNote rule 4 requires, what is planned, and
 * how private it will honestly be (levels from docs/private-defi-feasibility.md). No numbers, so
 * nothing on these pages can be mistaken for live data.
 */
export function Planned({
  kicker,
  title,
  intro,
  heading,
  body,
  privacy,
  ideas,
  live,
}: {
  kicker: string;
  title: string;
  intro: string;
  heading: string;
  body: string;
  privacy: string;
  ideas: [string, string][];
  /** A part of the page that is already live, shown first with its own labels. */
  live?: React.ReactNode;
}) {
  return (
    <>
      <PageTitle kicker={kicker} title={title}>
        {intro}
      </PageTitle>
      {live}
      <PreviewNote>
        {live ? `The rest of ${title} is not built yet. What follows describes what's planned; nothing in it trades or holds funds.` : <>{title} is not built yet. This page describes what&apos;s planned; nothing here trades or holds funds.</>}
      </PreviewNote>
      <Card>
        <div className="flex flex-col items-center gap-4 py-6 text-center">
          <Chest rarity="epic" size={80} />
          <h2 className="font-pixel text-sm uppercase coin-text">{heading}</h2>
          <p className="max-w-2xl text-dim">{body}</p>
          <p className="max-w-2xl rounded-sm border border-cyan/30 bg-cyan/5 px-3 py-2 font-mono text-xs text-cyan">
            <span className="font-semibold">PRIVACY ·</span> {privacy}
          </p>
        </div>
        <ul className="mt-2 grid gap-4 border-t border-dashed border-line pt-5 sm:grid-cols-3">
          {ideas.map(([t, b]) => (
            <li key={t}>
              <h3 className="font-pixel text-[10px] uppercase text-accent">{t}</h3>
              <p className="mt-2 text-sm text-dim">{b}</p>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
