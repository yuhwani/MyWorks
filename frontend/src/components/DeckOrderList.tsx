import { useState, type ReactNode } from "react";
import { Icon } from "./Icon";

const reorderType = "application/x-classrecording-deck-index";

/** Drag in desktop browsers or use the buttons on a touch screen or keyboard. */
export function DeckOrderList({ names, render, onOrder, className, disabled }: {
  names: string[];
  render: (name: string, index: number) => ReactNode;
  onOrder: (names: string[]) => Promise<void>;
  className: string;
  disabled?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const [over, setOver] = useState<number | null>(null);
  const [error, setError] = useState("");
  const locked = disabled || saving;

  async function move(from: number, to: number) {
    if (locked || !Number.isInteger(from) || from === to || from < 0 || from >= names.length || to < 0 || to >= names.length) return;
    const next = [...names];
    next.splice(to, 0, ...next.splice(from, 1));
    setSaving(true);
    setError("");
    try {
      await onOrder(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "자료 순서를 저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <ul className={`${className} deck-order`}>
        {names.map((name, index) => (
          <li key={name} className={over === index ? "deck-insert" : undefined}
            draggable={!locked && names.length > 1}
            onDragStart={event => {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData(reorderType, String(index));
            }}
            onDragOver={event => {
              if (locked || !event.dataTransfer.types.includes(reorderType)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setOver(index);
            }}
            onDragEnd={() => setOver(null)}
            onDrop={event => {
              if (!event.dataTransfer.types.includes(reorderType)) return;
              event.preventDefault();
              setOver(null);
              void move(Number(event.dataTransfer.getData(reorderType)), index);
            }}>
            <span className="deck-index" aria-hidden="true">{index + 1}</span>
            {render(name, index)}
            {names.length > 1 && <span className="deck-move">
              <button type="button" className="btn tiny ghost" aria-label={`${name} 위로 이동`} title="위로 이동"
                disabled={locked || index === 0} onClick={() => void move(index, index - 1)}>
                <Icon name="chevronDown" size={14} className="deck-up" />
              </button>
              <button type="button" className="btn tiny ghost" aria-label={`${name} 아래로 이동`} title="아래로 이동"
                disabled={locked || index === names.length - 1} onClick={() => void move(index, index + 1)}>
                <Icon name="chevronDown" size={14} />
              </button>
            </span>}
          </li>
        ))}
      </ul>
      {error && <div className="error-text small" role="alert">{error}</div>}
    </>
  );
}
