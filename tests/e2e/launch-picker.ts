import { expect, type Locator } from "@playwright/test";

/** The launch picker exposes a visible label over a transparent 1px radio. */
export async function selectPickerOption(picker: Locator, label: string): Promise<void> {
  await picker.getByText(label, { exact: true }).click({ timeout: 10_000 });
  await expect(picker.getByRole("radio", { name: label })).toBeChecked();
}
