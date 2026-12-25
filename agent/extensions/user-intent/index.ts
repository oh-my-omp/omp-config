import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { attachUserIntent } from "../_shared/omomp-shared/user-intent.ts";

export default function userIntent(pi: ExtensionAPI): void {
	attachUserIntent(pi);
}
