import { useEffect, useRef, useState, type CSSProperties } from 'react';

import { Codicon } from '../components/primitives';
import { openPicture, usePicture, type LoadedPicture } from './pictures';

const MAX_TILES = 6;
const MAX_HEIGHT = 420;

/** Pictures under a message: one is shown whole, several as a grid. */
export function MessagePictures({
  chatId,
  names,
  author,
}: {
  chatId: string;
  names: readonly string[];
  author: string;
}) {
  const [first] = names;
  if (!first) return null;
  if (names.length === 1) {
    return (
      <div className="chat-pictures one">
        <PictureButton
          chatId={chatId}
          name={first}
          label={`Open the picture from ${author}`}
          whole
        />
      </div>
    );
  }
  const shown = names.slice(0, MAX_TILES);
  return (
    <div className={`chat-pictures ${names.length === 2 || names.length === 4 ? 'two' : ''}`}>
      {shown.map((name, i) => (
        <PictureButton
          key={`${name} ${i}`}
          chatId={chatId}
          name={name}
          label={`Open picture ${i + 1} of ${names.length} from ${author}`}
          more={i === shown.length - 1 ? names.length - shown.length : 0}
        />
      ))}
    </div>
  );
}

/** Room for a picture that is shown whole, also before it is there. */
function wholeSize(picture: LoadedPicture | undefined): CSSProperties {
  const { width, height } = picture ?? { width: 440, height: 330 };
  return {
    aspectRatio: `${width} / ${height}`,
    width: Math.max(48, Math.min(width, (MAX_HEIGHT * width) / height)),
  };
}

/** A picture that opens large. */
export function PictureButton({
  chatId,
  name,
  label,
  more = 0,
  whole = false,
}: {
  chatId: string;
  name: string;
  label: string;
  /** How many pictures after this one are not shown. */
  more?: number;
  /** Show all of it, instead of filling a tile. */
  whole?: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(false);
  const { picture, atOnce, failed } = usePicture(chatId, name, near);

  // A long chat loads a picture only when it is about to be seen.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        setNear(true);
        observer.disconnect();
      },
      { rootMargin: '800px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <button
      ref={ref}
      type="button"
      className={`chat-picture ${whole ? 'whole' : ''}`}
      style={whole ? wholeSize(picture) : undefined}
      aria-label={more > 0 ? `${label}, and ${more} more` : label}
      title={failed ? 'This picture was deleted, or could not be loaded' : label}
      disabled={failed}
      onClick={() => openPicture(chatId, name)}
    >
      {picture ? (
        <img className={atOnce ? '' : 'fresh'} src={picture.url} alt="" draggable={false} />
      ) : (
        <span className={`blank ${failed ? '' : 'loading'}`}>
          <Codicon name="file-media" />
        </span>
      )}
      {more > 0 && (
        <span className="more" aria-hidden>
          +{more}
        </span>
      )}
    </button>
  );
}
