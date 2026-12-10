import packageJson from './package.json' with { type: 'json' };

import type { Plugin } from 'vite';

const { version } = packageJson;

// Bakes the package.json version into src, which semantic-release sets before publishing. A transform rather than
// `define`, since Vitest's workerd pool doesn't apply define replacements.
export function versionPlugin(): Plugin {
	return {
		name: 'version',
		transform(code, id) {
			if (id.includes('/src/') && code.includes('__VERSION__')) {
				// A null map keeps the existing sourcemap, which stays accurate since the replacement never moves lines
				return { code: code.replaceAll('__VERSION__', () => JSON.stringify(version)), map: null };
			}
		},
	};
}
