/**
 * Checks whether a from-import switches subsequent comparisons to Python's
 * alternative inequality spelling. An alias does not rename the feature.
 * @param module Imported module name.
 * @param level Relative import depth.
 * @param names Imported names before aliasing.
 * @returns Whether the import enables the diamond operator.
 */
export function importsBarryAsFLUFL(
	module: string | undefined,
	level: number | undefined,
	names: readonly { name: string }[],
): boolean {
	return (
		!level &&
		module === "__future__" &&
		names.some(({ name }) => name === "barry_as_FLUFL")
	);
}
