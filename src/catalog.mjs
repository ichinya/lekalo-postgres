import dialects from './dialects.json' with {type:'json'};
import {Refusal} from './provider.mjs';

const postgresNames = new Map(Object.entries(dialects.postgresTypes).flatMap(
  ([name, aliases]) => [name, ...aliases].map(alias => [alias, name])
));

function mysqlParameter(value) {
  const text = value.trim();
  if (/^\+?[0-9]+$/.test(text)) {
    const n = BigInt(text);
    if (n < 2n ** 64n) return n;
  }
  return text;
}

// The v0.4.0 catalog policy compares display parameters only if present on both sides.
function mysqlParts(type) {
  const open = type.indexOf('(');
  const close = type.lastIndexOf(')');
  const family = (open < 0 ? type : type.slice(0, open)).split(' ', 1)[0];
  const parameters = open >= 0 && close > open
    ? type.slice(open + 1, close).split(',').map(mysqlParameter) : null;
  return {family, parameters};
}
function mysqlEqual(a, b) {
  const left = mysqlParts(a), right = mysqlParts(b);
  return left.family === right.family && (!left.parameters || !right.parameters ||
    (left.parameters.length === right.parameters.length && left.parameters.every((p,i) => p === right.parameters[i])));
}

function sqliteAffinity(type) {
  const name = type.replace(/[a-z]/g, c => c.toUpperCase());
  if (name.includes('INT')) return 'INTEGER';
  if (/CHAR|CLOB|TEXT/.test(name)) return 'TEXT';
  if (name === '' || name.includes('BLOB')) return 'BLOB';
  if (/REAL|FLOA|DOUB/.test(name)) return 'REAL';
  return 'NUMERIC';
}

function postgresType(type) {
  if (/[^\x00-\x7f]/.test(type)) return null;
  const text = type.trim().toLowerCase().replace(/\s+/g,' ').replace(/\( | \)|, | ,/g, s => s.trim());
  const match = /^([a-z][a-z0-9]*(?: [a-z]+)*)(?:\(([0-9]+(?:,[0-9]+)?)\))?( (?:with|without) time zone)?((?:\[\])*)$/.exec(text);
  if (!match) return null;
  const [, base, parameters, zone = '', arrays] = match;
  const name = postgresNames.get(base + zone);
  if (!name) return null;
  let modifier = '';
  if (parameters) {
    if (name !== 'numeric' && (!['bit','bit varying','character','character varying','time with time zone',
      'time without time zone','timestamp with time zone','timestamp without time zone','interval'].includes(name) ||
      parameters.includes(','))) return null;
    modifier = '(' + parameters.split(',').map(p => p.replace(/^0+(?=[0-9])/, '')).join(',') + ')';
  }
  return name + modifier + arrays;
}

export function compareCatalog(dialect, types, legacy = false) {
  if (!Array.isArray(types) || types.length > 512*256) throw new Refusal('input-invalid');
  const equal = types.map(pair => {
    if (!legacy && (!pair || typeof pair !== 'object' || Object.keys(pair).length !== 2)) throw new Refusal('type-invalid');
    const a = pair?.declared, b = pair?.observed;
    if ([a,b].some(t => typeof t !== 'string' || (legacy ? Buffer.byteLength(t) > 64 : t.length > 512 || !t.isWellFormed() || [...t].length > 256) || (dialect !== 'sqlite' && !t))) {
      throw new Refusal('type-invalid');
    }
    switch (dialect) {
      case 'mysql':
      case 'mariadb': return mysqlEqual(a,b);
      case 'sqlite': return sqliteAffinity(a) === sqliteAffinity(b);
      case 'postgres': {
        if (a === b) return true;
        const left = postgresType(a);
        return left !== null && left === postgresType(b);
      }
      default: throw new Refusal('operation-unsupported');
    }
  });
  return {equal};
}
