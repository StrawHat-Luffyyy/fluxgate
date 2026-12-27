"use client";

import { useId, type ReactNode } from "react";

/** One choice out of a few that each need a sentence to explain them. */
export function ChoiceCards<T extends string>({
  legend,
  value,
  options,
  disabled,
  className = "",
  onChange,
}: {
  legend: string;
  /** Undefined while nothing is chosen, for a choice that has no safe default. */
  value: T | undefined;
  options: readonly { value: T; label: string; summary: ReactNode }[];
  disabled?: boolean;
  className?: string;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset disabled={disabled}>
      <legend className="pb-1.5 text-sm font-medium">{legend}</legend>
      <div className={`grid gap-2 ${className}`}>
        {options.map((option) => {
          const selected = value === option.value;
          return (
            <label
              key={option.value}
              className={`flex flex-col gap-1 rounded-md border p-3 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent ${
                selected ? "border-accent bg-accent-soft" : "border-line-strong"
              } ${disabled ? "cursor-not-allowed" : "cursor-pointer hover:border-fg-3"}`}
            >
              <span className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="radio"
                  name={name}
                  value={option.value}
                  checked={selected}
                  onChange={() => onChange(option.value)}
                  className="accent-[var(--accent)]"
                />
                {option.label}
              </span>
              <span className="text-xs text-fg-2">{option.summary}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
