import { randomInt } from 'node:crypto';

// Docmost orders sibling pages with fractional-indexing-jittered (base62).
// POST /pages/move requires a key of 5 to 12 characters. These match that package's
// generateKeyBetween and generateJitteredKeyBetween, including its reference vectors.

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = 62;
const ZERO = '0';
const FIRST_POSITIVE = 'a';
const MOST_POSITIVE = 'z';
const FIRST_NEGATIVE = 'Z';
const MOST_NEGATIVE = 'A';
const JITTER_RANGE = 47_665;

const digitValue = (char: string): number => {
  const code = char.charCodeAt(0);
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 90) {
    return code - 65 + 10;
  }
  if (code >= 97 && code <= 122) {
    return code - 97 + 36;
  }
  return -1;
};

const digitChar = (value: number): string => DIGITS.charAt(value);

const makeSameLength = (left: string, right: string, atStart: boolean, fill: string): [string, string] => {
  const length = Math.max(left.length, right.length);
  const pad = (value: string) => {
    const padding = fill.repeat(length - value.length);
    return atStart ? padding + value : value + padding;
  };
  return [pad(left), pad(right)];
};

const addKeys = (left: string, right: string): string => {
  const [paddedLeft, paddedRight] = makeSameLength(left, right, true, ZERO);
  const result: string[] = [];
  let carry = 0;
  for (let index = paddedLeft.length - 1; index >= 0; index--) {
    const sum = digitValue(paddedLeft.charAt(index)) + digitValue(paddedRight.charAt(index)) + carry;
    carry = Math.floor(sum / BASE);
    result.push(digitChar(sum % BASE));
  }
  if (carry > 0) {
    result.push(digitChar(carry));
  }
  return result.reverse().join('');
};

const subtractKeys = (left: string, right: string, stripLeadingZeros: boolean): string => {
  const [paddedLeft, paddedRight] = makeSameLength(left, right, true, ZERO);
  const result: string[] = [];
  let borrow = 0;
  for (let index = paddedLeft.length - 1; index >= 0; index--) {
    let leftDigit = digitValue(paddedLeft.charAt(index));
    const rightDigit = digitValue(paddedRight.charAt(index)) + borrow;
    if (leftDigit < rightDigit) {
      borrow = 1;
      leftDigit += BASE;
    } else {
      borrow = 0;
    }
    result.push(digitChar(leftDigit - rightDigit));
  }
  if (borrow > 0) {
    throw new Error('subtraction result is negative');
  }
  const digits = result.reverse();
  while (stripLeadingZeros && digits.length > 1 && digits[0] === ZERO) {
    digits.shift();
  }
  return digits.join('');
};

const incrementKey = (key: string): string => addKeys(key, '1');

const decrementKey = (key: string): string => subtractKeys(key, '1', false);

const encodeToCharset = (value: number): string => {
  if (value === 0) {
    return ZERO;
  }
  const digits: string[] = [];
  let remaining = value;
  while (remaining > 0) {
    digits.push(digitChar(remaining % BASE));
    remaining = Math.floor(remaining / BASE);
  }
  return digits.reverse().join('');
};

const decodeToNumber = (key: string): number => {
  let value = 0;
  for (const char of key) {
    value = value * BASE + digitValue(char);
  }
  return value;
};

const lexicalDistance = (left: string, right: string): number => {
  const [paddedLeft, paddedRight] = makeSameLength(left, right, false, ZERO);
  const [lower, upper] = paddedLeft <= paddedRight ? [paddedLeft, paddedRight] : [paddedRight, paddedLeft];
  return decodeToNumber(subtractKeys(upper, lower, true));
};

const midpoint = (lower: string, upper: string): string => {
  const [initialLower, paddedUpper] = makeSameLength(lower, upper, false, ZERO);
  let paddedLower = initialLower;
  let distance = lexicalDistance(paddedLower, paddedUpper);
  if (distance === 1) {
    paddedLower += ZERO;
    distance = BASE;
  }
  return addKeys(paddedLower, encodeToCharset(Math.floor(distance / 2)));
};

const distanceBetween = (left: string, right: string): number => Math.abs(digitValue(left) - digitValue(right));

const integerHead = (integer: string): string => {
  let index = 0;
  const first = integer.charAt(0);
  if (first === MOST_POSITIVE || first === MOST_NEGATIVE) {
    while (index < integer.length && integer.charAt(index) === first) {
      index += 1;
    }
  }
  return integer.slice(0, Math.min(index + 1, integer.length));
};

const integerLengthSecondLevel = (key: string, positive: boolean): number => {
  if (key.length === 0) {
    return 2;
  }
  const first = key.charAt(0);
  if (first === MOST_POSITIVE && positive) {
    return distanceBetween(first, MOST_NEGATIVE) + 1 + integerLengthSecondLevel(key.slice(1), positive);
  }
  if (first === MOST_NEGATIVE && !positive) {
    return distanceBetween(first, MOST_POSITIVE) + 1 + integerLengthSecondLevel(key.slice(1), positive);
  }
  return positive ? distanceBetween(first, MOST_NEGATIVE) + 2 : distanceBetween(first, MOST_POSITIVE) + 2;
};

const integerLength = (head: string): number => {
  const first = head.charAt(0);
  if (first === MOST_POSITIVE) {
    return distanceBetween(first, FIRST_POSITIVE) + 1 + integerLengthSecondLevel(head.slice(1), true);
  }
  if (first === MOST_NEGATIVE) {
    return distanceBetween(first, FIRST_NEGATIVE) + 1 + integerLengthSecondLevel(head.slice(1), false);
  }
  return first >= FIRST_POSITIVE
    ? distanceBetween(first, FIRST_POSITIVE) + 2
    : distanceBetween(first, FIRST_NEGATIVE) + 2;
};

const integerPart = (orderKey: string): string => {
  const head = integerHead(orderKey);
  const length = integerLength(head);
  if (length > orderKey.length) {
    throw new Error(`invalid order key "${orderKey}"`);
  }
  return orderKey.slice(0, length);
};

const startOnNewHead = (head: string, upper: boolean): string => {
  const fill = upper ? digitChar(BASE - 1) : digitChar(0);
  return head + fill.repeat(integerLength(head) - head.length);
};

const incrementIntegerHead = (head: string): string => {
  const inPositive = head.charAt(0) >= FIRST_POSITIVE;
  const nextHead = incrementKey(head);
  if (inPositive && nextHead.at(-1) === MOST_POSITIVE) {
    return nextHead + MOST_NEGATIVE;
  }
  if (!inPositive && head.at(-1) === MOST_POSITIVE) {
    return head.slice(0, -1);
  }
  return nextHead;
};

const decrementIntegerHead = (head: string): string => {
  const inPositive = head.charAt(0) >= FIRST_POSITIVE;
  if (inPositive && head.at(-1) === MOST_NEGATIVE) {
    return decrementKey(head.slice(0, -1));
  }
  if (!inPositive && head.at(-1) === MOST_NEGATIVE) {
    return head + MOST_POSITIVE;
  }
  return decrementKey(head);
};

const incrementInteger = (integer: string): string => {
  const head = integerHead(integer);
  const digits = integer.slice(head.length);
  if ([...digits].some((digit) => digit !== MOST_POSITIVE)) {
    return head + incrementKey(digits);
  }
  return startOnNewHead(incrementIntegerHead(head), false);
};

const decrementInteger = (integer: string): string => {
  const head = integerHead(integer);
  const digits = integer.slice(head.length);
  if ([...digits].some((digit) => digit !== ZERO)) {
    return head + decrementKey(digits);
  }
  return startOnNewHead(decrementIntegerHead(head), true);
};

const keyBetween = (lower?: string, upper?: string): string => {
  if (lower !== undefined) {
    integerPart(lower);
  }
  if (upper !== undefined) {
    integerPart(upper);
  }
  if (lower === undefined && upper === undefined) {
    return FIRST_POSITIVE + ZERO;
  }
  if (lower === undefined && upper !== undefined) {
    return decrementInteger(integerPart(upper));
  }
  if (lower !== undefined && upper === undefined) {
    return incrementInteger(integerPart(lower));
  }
  if (lower !== undefined && upper !== undefined) {
    if (lower >= upper) {
      throw new Error(`${lower} >= ${upper}`);
    }
    return midpoint(lower, upper);
  }
  throw new Error('No bounds for a position key.');
};

const paddingForDistance = (distance: number): number => {
  const gap = Math.max(0, JITTER_RANGE - distance);
  let power = 1;
  for (let index = 0; index <= 12; index++) {
    if (power > gap) {
      return index;
    }
    power *= BASE;
  }
  return 0;
};

const paddingForJitter = (orderKey: string, upper?: string): number => {
  const nextInteger = incrementInteger(integerPart(orderKey));
  let needed = 0;
  if (upper !== undefined) {
    const distanceToUpper = lexicalDistance(orderKey, upper);
    if (distanceToUpper < JITTER_RANGE + 1) {
      needed = Math.max(needed, paddingForDistance(distanceToUpper));
    }
  }
  const distanceToNext = lexicalDistance(orderKey, nextInteger);
  if (distanceToNext < JITTER_RANGE + 1) {
    needed = Math.max(needed, paddingForDistance(distanceToNext));
  }
  return needed;
};

const MAX_POSITION_LENGTH = 12;

const positionFault = (key: string, lower?: string, upper?: string): string | undefined => {
  if (key.length < 5 || key.length > MAX_POSITION_LENGTH) {
    return `Generated position "${key}" is ${key.length} characters; Docmost requires 5 to ${MAX_POSITION_LENGTH}.`;
  }
  if (lower !== undefined && key <= lower) {
    return `Generated position "${key}" does not sort after "${lower}".`;
  }
  if (upper !== undefined && key >= upper) {
    return `Generated position "${key}" does not sort before "${upper}".`;
  }
  return undefined;
};

// shift is fixed in tests. Callers omit it so each key gets a fresh jitter.
export const positionBetween = (lower?: string, upper?: string, shift = randomInt(JITTER_RANGE)): string => {
  const key = keyBetween(lower, upper);
  const padding = paddingForJitter(key, upper);
  // The jitter is added below the key's last character, on zeros that make room for it. Where the siblings are packed
  // so close that the key with all its room is too long, less room is tried, and last the key with no jitter at all:
  // a key that sorts in place and fits is better than refusing to place the page.
  let fault: string | undefined;
  for (let room = padding; room >= 0; room -= 1) {
    const jittered = addKeys(room > 0 ? key + ZERO.repeat(room) : key, encodeToCharset(shift));
    const jitterFault = positionFault(jittered, lower, upper);
    if (jitterFault === undefined) {
      return jittered;
    }
    fault ??= jitterFault;
  }
  if (positionFault(key, lower, upper) === undefined) {
    return key;
  }
  throw new Error(fault ?? `No position fits between "${lower}" and "${upper}".`);
};
