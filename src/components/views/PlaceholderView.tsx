import { Codicon } from '../primitives';
import { ViewTitle } from './common';

/** A tidy "coming later" view for activity-bar entries not built yet. */
export function PlaceholderView({
  title,
  icon,
  text,
}: {
  title: string;
  icon: string;
  text: string;
}) {
  return (
    <>
      <ViewTitle title={title} />
      <div className="placeholder-view">
        <Codicon name={icon} />
        <h3>Coming in Milestone 2</h3>
        <p style={{ margin: 0 }}>{text}</p>
      </div>
    </>
  );
}
