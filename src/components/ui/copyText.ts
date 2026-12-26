import { appStore } from "../../store/appStore";

/** Copies text and says so. */
export async function copyText(text: string, message: string): Promise<void> {
  await navigator.clipboard.writeText(text);
  appStore.getState().showToast(message);
}
