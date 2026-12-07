package main

import (
	"strconv"
	"strings"
)

// Migration rewrites preserve values only for the following PostgreSQL type
// transitions. The planner must ask the provider before emitting ALTER TYPE.
func assignmentCast(from, to string) bool {
	if from == to {
		return true
	}

	rank := map[string]int{"smallint": 1, "integer": 2, "bigint": 3, "real": 4, "double precision": 5}
	if source := rank[from]; source != 0 {
		return rank[to] >= source || strings.HasPrefix(to, "numeric(")
	}

	fromDecimal, toDecimal := strings.HasPrefix(from, "numeric("), strings.HasPrefix(to, "numeric(")
	if fromDecimal && toDecimal {
		fp, fs, fromOK := decimalSize(from)
		tp, ts, toOK := decimalSize(to)
		return fromOK && toOK && tp >= fp && ts >= fs
	}

	fromVarchar, toVarchar := strings.HasPrefix(from, "varchar("), strings.HasPrefix(to, "varchar(")
	if fromVarchar && toVarchar {
		length := func(value string) (int64, error) {
			return strconv.ParseInt(strings.TrimSuffix(strings.TrimPrefix(value, "varchar("), ")"), 10, 64)
		}
		if !strings.HasSuffix(from, ")") || !strings.HasSuffix(to, ")") {
			return false
		}
		fromLength, fromErr := length(from)
		toLength, toErr := length(to)
		return fromErr == nil && toErr == nil && toLength >= fromLength
	}
	return (fromVarchar && to == "text") || (from == "text" && toVarchar) ||
		(from == "json" && to == "jsonb") || (from == "jsonb" && to == "json")
}

func decimalSize(value string) (int64, int64, bool) {
	arguments, ok := strings.CutSuffix(strings.TrimPrefix(value, "numeric("), ")")
	precision, scale, pair := strings.Cut(arguments, ",")
	p, precisionErr := strconv.ParseInt(strings.TrimSpace(precision), 10, 64)
	s, scaleErr := strconv.ParseInt(strings.TrimSpace(scale), 10, 64)
	return p, s, ok && pair && precisionErr == nil && scaleErr == nil
}
