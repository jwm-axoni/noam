// SPDX-License-Identifier: Apache-2.0

import type { KeyboardEvent } from "react";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

/**
 * One-of-N choice drawn inline: a pill track for short labels, or a stack of
 * bordered cards when each option carries a hint. Either way it is a radio
 * group with roving focus, so it takes one tab stop and arrow keys move.
 */
export function SegmentedControl<T extends string>({
  value,
  options,
  onSelect,
  ariaLabel,
  variant = "segmented",
}: {
  value: T;
  options: readonly SegmentedOption<T>[];
  onSelect: (value: T) => void;
  ariaLabel: string;
  variant?: "segmented" | "cards";
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const index = options.findIndex((option) => option.value === value);
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? options.length - 1
          : (index + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1) +
              options.length) %
            options.length;
    const next = options[nextIndex];
    onSelect(next.value);
    event.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-segment="${next.value}"]`)
      ?.focus();
  };

  return (
    <div
      className={variant === "cards" ? "settings-choice-cards" : "settings-segmented"}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const on = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-segment={option.value}
            className={on ? "on" : undefined}
            title={variant === "segmented" ? option.hint : undefined}
            onClick={() => onSelect(option.value)}
            onKeyDown={onKeyDown}
          >
            {variant === "cards" ? (
              <>
                <span className="settings-choice-radio" aria-hidden="true" />
                <span className="settings-choice-copy">
                  <span className="settings-choice-label">{option.label}</span>
                  {option.hint && <span className="settings-choice-hint">{option.hint}</span>}
                </span>
              </>
            ) : (
              option.label
            )}
          </button>
        );
      })}
    </div>
  );
}
