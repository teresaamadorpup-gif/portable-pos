"use client";

import { useEffect, useRef, useState, type SetStateAction } from "react";
import { clearDraft, readDraft, saveDraftField } from "@/lib/register-store";

/** A form's unfinished entries, kept on this phone until the form is submitted. */
export interface Draft {
  values: Record<string, unknown>;
  save: (field: string, value: unknown) => void;
  clear: () => Promise<void>;
}

/** Null until the saved entries are read. Wait for it before showing the form, so its fields start with them. */
export function useDraft(register: string, businessId: string, name: string): Draft | null {
  const [draft, setDraft] = useState<Draft | null>(null);
  useEffect(() => {
    let live = true;
    let done = false;
    // The form still works when this phone can't save: it only loses the entries on closing.
    void readDraft(register, businessId, name).catch(() => ({})).then((values) => {
      if (live) setDraft({
        values,
        save: (field, value) => { if (!done) void saveDraftField(register, businessId, name, field, value).catch(() => {}); },
        clear: () => { done = true; return clearDraft(register, businessId, name).catch(() => {}); },
      });
    });
    return () => { live = false; };
  }, [register, businessId, name]);
  return draft;
}

/** Like useState, but each change is saved to the draft right away. */
export function useDraftState<T>(draft: Draft | undefined, field: string, initial: T | (() => T)) {
  const [value, setValue] = useState<T>(() => draft && field in draft.values ? draft.values[field] as T
    : initial instanceof Function ? initial() : initial);
  const latest = useRef(value);
  function set(next: SetStateAction<T>) {
    latest.current = next instanceof Function ? next(latest.current) : next;
    setValue(latest.current);
    draft?.save(field, latest.current);
  }
  return [value, set] as const;
}
