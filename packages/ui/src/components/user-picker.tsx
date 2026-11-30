import { Combobox } from "@base-ui/react/combobox";
import { useId, useState } from "react";
import { Input } from "./input";
import { Label } from "./label";

export interface UserOption {
  readonly sub: string;
  readonly name: string | null;
  readonly email: string | null;
}

const labelFor = (user: UserOption) => user.name?.trim() || user.email?.trim() || user.sub;

export function UserPicker({
  label,
  users,
  value,
  onChange,
  onSearch,
  status,
  disabled,
}: {
  label: string;
  users: readonly UserOption[];
  value: UserOption | null;
  onChange: (user: UserOption | null) => void;
  onSearch?: (query: string) => void;
  status?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const [draft, setDraft] = useState("");
  return (
    <div className="grid min-w-0 flex-1 gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Combobox.Root<UserOption>
        items={users}
        value={value}
        onValueChange={(user) => {
          setDraft("");
          onSearch?.("");
          onChange(user);
        }}
        inputValue={value === null ? draft : labelFor(value)}
        onInputValueChange={(query, details) => {
          if (details.reason !== "input-change") return;
          setDraft(query);
          onSearch?.(query);
          if (value !== null) onChange(null);
        }}
        openOnInputClick
        itemToStringLabel={labelFor}
        isItemEqualToValue={(item, selected) => item.sub === selected.sub}
        filter={onSearch ? null : (user, query) => {
          const fields = [user.name, user.email, user.sub].join(" ").toLowerCase();
          return query.toLowerCase().trim().split(/\s+/).every((term) => fields.includes(term));
        }}
        disabled={disabled}
      >
        <Combobox.Input
          id={id}
          render={<Input />}
          placeholder="Search by name, email, or user ID"
          maxLength={200}
        />
        <Combobox.Portal>
          <Combobox.Positioner sideOffset={4} className="z-50">
            <Combobox.Popup className="w-[var(--anchor-width)] rounded-md border bg-popover text-popover-foreground shadow-md">
              {status ? (
                <Combobox.Status className="px-3 py-2 text-sm text-muted-foreground">{status}</Combobox.Status>
              ) : (
                <Combobox.Empty className="px-3 py-2 text-sm text-muted-foreground">No matching users</Combobox.Empty>
              )}
              <Combobox.List className="max-h-64 overflow-y-auto">
                {(user: UserOption) => (
                  <Combobox.Item
                    key={user.sub}
                    value={user}
                    className="cursor-default px-3 py-2 text-sm data-[highlighted]:bg-muted"
                  >
                    <div className="break-words">{labelFor(user)}</div>
                    <div className="break-all text-xs text-muted-foreground">
                      {user.email && user.email !== labelFor(user) ? user.email : user.sub !== labelFor(user) ? user.sub : null}
                    </div>
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </div>
  );
}
