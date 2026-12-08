package main

import (
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

func compareCatalog(dialect string, raw json.RawMessage, legacy bool) (any, error) {
	var types []json.RawMessage
	if err := json.Unmarshal(raw, &types); err != nil || types == nil || len(types) > 512*256 {
		return nil, errors.New("input-invalid")
	}
	equal := make([]bool, len(types))
	for i, rawPair := range types {
		var pair map[string]json.RawMessage
		if json.Unmarshal(rawPair, &pair) != nil || (!legacy && len(pair) != 2) {
			return nil, errors.New("type-invalid")
		}
		var values [2]string
		for n, key := range []string{"declared", "observed"} {
			var text *string
			if json.Unmarshal(pair[key], &text) != nil || text == nil || !validTypeSize(*text, legacy) || (!legacy && strings.ContainsRune(*text, utf8.RuneError) && !pairedEscapes(pair[key])) || (dialect != "sqlite" && *text == "") {
				return nil, errors.New("type-invalid")
			}
			values[n] = *text
		}
		a, b := values[0], values[1]
		switch dialect {
		case "mysql", "mariadb":
			equal[i] = mysqlTypeEqual(a, b)
		case "sqlite":
			equal[i] = sqliteAffinity(a) == sqliteAffinity(b)
		case "postgres":
			equal[i] = a == b
			if !equal[i] {
				left := postgresType(a)
				equal[i] = left != "" && left == postgresType(b)
			}
		default:
			return nil, errors.New("operation-unsupported")
		}
	}
	return map[string]any{"equal": equal}, nil
}

func validTypeSize(text string, legacy bool) bool {
	if legacy {
		return len(text) <= 64
	}
	return len(text) <= 1024 && utf8.RuneCountInString(text) <= 256
}

// encoding/json replaces a lone UTF-16 surrogate with U+FFFD. Keep actual replacement
// characters valid and reject malformed escaped input before it can compare equal.
func pairedEscapes(raw []byte) bool {
	for i := 1; i < len(raw)-1; i++ {
		if raw[i] != '\\' {
			continue
		}
		i++
		if raw[i] != 'u' {
			continue
		}
		number, _ := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		i += 4
		if !utf16.IsSurrogate(rune(number)) {
			continue
		}
		if i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
			return false
		}
		next, _ := strconv.ParseUint(string(raw[i+3:i+7]), 16, 16)
		if utf16.DecodeRune(rune(number), rune(next)) == utf8.RuneError {
			return false
		}
		i += 6
	}
	return true
}

// Preserve the legacy v0.4.0 policy: compare display parameters only when both sides supply them.
func mysqlTypeParts(t string) (string, []string) {
	head, rest, open := strings.Cut(t, "(")
	family, _, _ := strings.Cut(head, " ")
	end := strings.LastIndexByte(rest, ')')
	if !open || end < 0 {
		return family, nil
	}
	params := strings.Split(rest[:end], ",")
	for i, p := range params {
		// Match the ECMAScript whitespace used by the original catalog service.
		p = strings.TrimFunc(p, func(r rune) bool { return r == '\ufeff' || (r != '\u0085' && unicode.IsSpace(r)) })
		digits := strings.TrimPrefix(p, "+")
		if n, err := strconv.ParseUint(digits, 10, 64); err == nil {
			params[i] = strconv.FormatUint(n, 10)
		} else {
			params[i] = p
		}
	}
	return family, params
}
func mysqlTypeEqual(a, b string) bool {
	left, p := mysqlTypeParts(a)
	right, q := mysqlTypeParts(b)
	return left == right && (p == nil || q == nil || slices.Equal(p, q))
}

// SQLite's rules are ordered. "FLOATING POINT" has INTEGER affinity; an absent type has BLOB affinity.
func sqliteAffinity(t string) string {
	name := asciiUpper(t)
	switch {
	case strings.Contains(name, "INT"):
		return "INTEGER"
	case strings.Contains(name, "CHAR") || strings.Contains(name, "CLOB") || strings.Contains(name, "TEXT"):
		return "TEXT"
	case name == "" || strings.Contains(name, "BLOB"):
		return "BLOB"
	case strings.Contains(name, "REAL") || strings.Contains(name, "FLOA") || strings.Contains(name, "DOUB"):
		return "REAL"
	default:
		return "NUMERIC"
	}
}
func asciiUpper(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' {
			return r - ('a' - 'A')
		}
		return r
	}, s)
}

var pgSpaces = strings.NewReplacer("( ", "(", " )", ")", ", ", ",", " ,", ",")
var pgSpelling = regexp.MustCompile(`^([a-z][a-z0-9]*( [a-z]+)*)(?:\(([0-9]+(?:,[0-9]+)?)\))?( (?:with|without) time zone)?((?:\[\])*)$`)

// Normalize identities of known built-ins. An unrecognized or qualified type only matches its exact spelling.
func postgresType(t string) string {
	for _, r := range t {
		if r > 127 {
			return ""
		}
	}
	t = strings.ToLower(strings.Join(strings.Fields(t), " "))
	t = pgSpaces.Replace(t)
	m := pgSpelling.FindStringSubmatch(t)
	if m == nil {
		return ""
	}
	name := postgresNames[m[1]+m[4]]
	if name == "" {
		return ""
	}
	params := m[3]
	if params != "" {
		switch name {
		case "numeric":
		case "bit", "bit varying", "character", "character varying", "time with time zone", "time without time zone", "timestamp with time zone", "timestamp without time zone", "interval":
			if strings.Contains(params, ",") {
				return ""
			}
		default:
			return ""
		}
		parts := strings.Split(params, ",")
		for i, part := range parts {
			parts[i] = strings.TrimLeft(part, "0")
			if parts[i] == "" {
				parts[i] = "0"
			}
		}
		params = "(" + strings.Join(parts, ",") + ")"
	}
	return name + params + m[5]
}
