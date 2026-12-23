// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

export const LIVE_FORMULAS = String.raw`
"P" & 2 + 3 * 4 & "!" => NaN!
"x" & (1 / 0) => xInfinity
1 + 2 * 3 => 7
(1 + 2) * 3 => 9
20 / 2 / 5 => 2
10 - 3 - 2 => 5
2 * -3 + 10 / (3 - 1) => -1
--2 => 2
.5 + 2.5 => 3
"3" * 2 => #ERROR
"no number" + 1 => #ERROR
1 / 0 => #ERROR
0 / 0 => #ERROR
""!=0 => FALSE
0!="" => FALSE
""!=BLANK() => TRUE
"2.50"!=2.5 => FALSE
"a"!=0 => TRUE
"0"=0 => TRUE
"0"=BLANK() => FALSE
" "=0 => TRUE
""=FALSE() => TRUE
"abc"=0 => FALSE
"5"=5 => TRUE
"abc">5 => FALSE
"abc"<5 => FALSE
"abc">=5 => FALSE
""<1 => TRUE
"">1 => FALSE
"2020-01-01"<BLANK() => FALSE
"1"&9+1 => 20
1+1&"1" => 21
5-1&"1" => 41
"1"&2*3 => 16
2&1>3 => TRUE
"5"+1 => 6
"5"-1 => 4
"a"+1 => #ERROR
"a"+"b" => #ERROR
"5"+"6" => 11
"5"*2 => #ERROR
"5"/1 => #ERROR
-"5" => -5
-"a" => #ERROR
-BLANK() => 0
-TRUE() => -1
1/0+1 => #ERROR
0/0 => #ERROR
1/0>5 => TRUE
-1/0<5 => TRUE
1/3 => 0.3333333333333333
(1=1)&"a" => TRUEa
1/0=1/0 => TRUE
1/0=-1/0 => FALSE
(1/0)*0=0 => FALSE
"5"*"2" => #ERROR
"TRUE"=TRUE() => FALSE
"a\\b" => a\b
"\q"="\\q" => TRUE
.5=0.5 => TRUE
2 = 2 => TRUE
(0/0)="NaN" => FALSE
(0/0)=(0/0) => FALSE
(0/0)!=(0/0) => TRUE
(0/0)&"" => NaN
(1/0)="Infinity" => TRUE
"a"&(0/0) => aNaN
0.1+0.2 => 0.30000000000000004
100000000000000000000000 => 1e+23
ABS("-5") => 5
ABS("a") => #ERROR
ABS(BLANK()) => #ERROR
ABS(-1/0)>5 => TRUE
AND(FALSE(), ERROR()) => #ERROR
AND() => TRUE
AND(1/0,1) => TRUE
AND(0/0,1) => FALSE
and(1,1) => TRUE
And(1,1) => TRUE
AND(1,LEN(123)) => #ERROR
ARRAYCOMPACT("a") => a
ARRAYFLATTEN("a") => a
ARRAYJOIN("a","b") => a
ARRAYJOIN(5) => 5
ARRAYJOIN(BLANK()) =>
ARRAYJOIN("a, b","-") => a, b
ARRAYJOIN() =>
ARRAYSLICE("abc",1,1) => abc
ARRAYUNIQUE(5) => 5
AVERAGE("4",2) => 2
AVERAGE("a",2) => 2
AVERAGE(BLANK()) => #ERROR
AVERAGE() => #ERROR
AVERAGE(TRUE(),3) => 3
BLANK() + 2 => 2
BLANK()!="" => TRUE
BLANK()!=0 => TRUE
BLANK()<"a" => FALSE
BLANK()>"a" => FALSE
BLANK()<"" => FALSE
BLANK()<BLANK() => FALSE
BLANK()<=BLANK() => TRUE
BLANK()+1 => 1
BLANK()*2 => 0
CEILING(2.5,2) => 4
CEILING(0.7,0.1) => 0.7
CEILING(-5,2) => -4
CEILING(5,-2) => 6
CEILING(5,0) => 0
CONCATENATE("x", 3, TRUE(), BLANK()) => x3TRUE
CONCATENATE("x", ERROR()) => #ERROR
CONCATENATE(1,TRUE(),BLANK()) => 1TRUE
CONCATENATE() =>
CONCATENATE(TODAY())=TODAY()&"" => TRUE
CONCATENATE(1/0) => Infinity
COUNT(TRUE()) => 0
COUNT(BLANK()) => 0
COUNT("5") => 0
COUNT() => 0
COUNT(TODAY()) => 0
COUNT(ERROR()) => #ERROR
COUNTA(FALSE()) => 1
COUNTA(0) => 1
COUNTA(" ") => 1
COUNTA() => 0
COUNTA(ERROR()) => 1
COUNTALL() => 0
COUNTALL(BLANK()) => 1
COUNTALL(ERROR()) => #ERROR
CREATED_TIME()>0 => FALSE
CREATED_TIME()>"x" => FALSE
CREATED_TIME()<"x" => TRUE
DATEADD("2026-01-01",1) => 2026-01-01T00:00:00.001Z
DATEADD("2026-01-01",1,"fortnight") => 2026-01-01T00:00:00.000Z
DATEADD("2026-01-01","2","day") => 2026-01-03T00:00:00.000Z
DATEADD("2026-01-01",-1.9,"days") => 2025-12-31T00:00:00.000Z
DATEADD("2026-01-01",1.5,"months") => 2026-02-01T00:00:00.000Z
DATEADD(BLANK(),1,"day") => #ERROR
DATESTR("2025-02-29") => #ERROR
DATESTR("2026-02-31") => #ERROR
DATESTR("x") => #ERROR
DATETIME_DIFF("2026-01-01","2026-01-03","days") => -2
DATETIME_DIFF("2026-01-01","2026-01-03") => -172800
DATETIME_DIFF("2026-01-01","2026-01-03T12:00:00.000Z","days") => -2
DATETIME_DIFF("2026-01-01","2026-01-03","fortnight") => -172800000
DATETIME_DIFF("x","2026-01-01","days") => #ERROR
DATETIME_FORMAT("07/10/19", "YYYY-MM-DD") => 2019-07-10
DATETIME_FORMAT("4 Mar 2017 7:00", "YYYY-MM-DD HH:mm") => 2017-03-04 07:00
DATETIME_FORMAT("2026-07-01T12:34:56.789Z", "dddd, MMMM Do YYYY [at] h:mm:ss.SSS A Z") => Wednesday, July 1st 2026 at 12:34:56.789 PM +00:00
DATETIME_FORMAT("2026-07-01", "L [week] W [quarter] Q") => 07/01/2026 week 27 quarter 3
DATETIME_FORMAT("2026-01-01T00:30:00+02:00", "YYYY-MM-DD HH:mm") => 2025-12-31 22:30
DATETIME_FORMAT(BLANK(), "YYYY") => #ERROR
DATETIME_FORMAT("bad", "YYYY") => #ERROR
DATETIME_FORMAT(SET_TIMEZONE("2026-01-01T00:30:00.000Z","Mars/Base"),"YYYY-MM-DD HH:mm") => 2026-01-01 00:30
DATETIME_FORMAT(SET_TIMEZONE("2026-07-01T00:30:00.000Z","America/New_York"),"HH:mm Z z") => 20:30 -04:00 EDT
DATETIME_FORMAT(SET_TIMEZONE("2026-01-01","GMT"),"HH") => 00
DATETIME_FORMAT(DATEADD(SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York"),1,"day"),"YYYY-MM-DD HH:mm") => 2026-01-01 19:30
DATETIME_FORMAT(SET_LOCALE("2026-07-10","xx"),"MMMM") => July
DATETIME_FORMAT(BLANK(),"YYYY") => #ERROR
DATETIME_FORMAT("x","YYYY") => #ERROR
DATETIME_PARSE("6/24/2026 17:00") => 2026-06-24T17:00:00.000Z
DATETIME_PARSE("2026/06/24 17:00") => 2026-06-24T17:00:00.000Z
DATETIME_PARSE("2026-06-24 5pm") => 2026-06-24T00:00:00.000Z
DATETIME_PARSE("24/06/2026") => #ERROR
DATETIME_PARSE("6.24.2026") => 2026-06-24T00:00:00.000Z
DATETIME_PARSE("6/24/26") => 2026-06-24T00:00:00.000Z
DATETIME_PARSE("June 24th, 2026") => #ERROR
DAY("x") => #ERROR
DAY("2026-01-01T00:30:00+02:00") => 31
DAY(SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York")) => 1
ENCODE_URL_COMPONENT("é&/") => %C3%A9%26%2F
ENCODE_URL_COMPONENT(5) => 5
ENCODE_URL_COMPONENT(BLANK()) => #ERROR
ENCODE_URL_COMPONENT(TRUE()) => #ERROR
ERROR()&"a" => #ERROR
EVEN(0) => 0
EVEN(3) => 4
EVEN(-3) => -4
EVEN(2.2) => 4
EVEN(2) => 2
EXP(1) => 2.718281828459045
FALSE()!=BLANK() => TRUE
FALSE()!=0 => FALSE
FALSE()&"a" => FALSEa
FIND("2",123) => #ERROR
FIND(2,"123") => 2
FIND("a",BLANK()) =>
FIND("R",TRUE()) => #ERROR
FIND("T",TODAY()) => 11
FIND("a","abca",0) => 1
FIND("a","abca",-1) => 1
FLOOR(1.99,0.1) => 1.9
FLOOR(5,0) => 0
FLOOR(-5,2) => -6
FROMNOW(DATEADD(NOW(),-3,"hours")) => 3 hours
FROMNOW(DATEADD(NOW(),3,"days")) => 3 days
FROMNOW(NOW()) => a few seconds
FROMNOW("x") => Invalid date
HOUR("2026-07-01T12:34:56Z") => 12
HOUR(SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York")) => 19
IF(1 / 0 = 1 / 0, 1, 0) => 1
IF(TRUE(), 7, 1 / 0) => 7
IF(FALSE(), 1 / 0, "ok") => ok
IF(FALSE(), "unused") =>
IF(ERROR(), 1, 2) => #ERROR
IF(ISERROR(1 / 0), "caught", "missed") => caught
IF(IS_SAME("2026-07-01", "2026-07-31", "months"), 1, 0) => 1
IF(IS_SAME("2026-07-01", "2025-07-01", "month"), 1, 0) => 0
IF(IS_SAME("2026-07-01", "2026-08-01", "quarter"), 1, 0) => 1
IF(IS_SAME("2026-07-01", "2026-07-01T23:59:00Z", "days"), 1, 0) => 1
IF(IS_SAME("2026-07-01", "2026-07-02", "day"), 1, 0) => 0
IF(IS_SAME("2026-07-01T00:00:00.100Z", "2026-07-01T00:00:00.900Z"), 1, 0) => 1
IF(IS_SAME("2026-07-01T00:00:00.100Z", "2026-07-01T00:00:01Z"), 1, 0) => 0
IF(IS_SAME("2026-01-01T00:30:00+02:00", "2025-12-31", "day"), 1, 0) => 1
IF(1) =>
IF(0) =>
IF(0,1) =>
IF(1/0,1,2) => 1
IF(" ",1,2) => 1
IF("0",1,2) => 1
IF(ERROR(),1,2) => #ERROR
IF(0/0,1,2) => 2
IF("a"+1,1,2) => 2
IF() =>
IF(TODAY()>BLANK(),1,2) => #ERROR
IF(YEAR(""),1,2) => 2
IF(AVERAGE(),1,2) => 2
IF(DATESTR("x"),1,2) => #ERROR
IF(DATEADD("x",1,"day"),1,2) => #ERROR
IF(DATETIME_DIFF("x","y","day"),1,2) => 2
IF("5"*2,1,2) => #ERROR
IF("5"/2,1,2) => #ERROR
IF(-"a",1,2) => 2
IF(HOUR("x"),1,2) => 2
IF(MOD(7,0),1,2) => #ERROR
IF(SQRT(-1),1,2) => #ERROR
IF(REGEX_EXTRACT("a","b"),1,2) => #ERROR
IF(IS_BEFORE(BLANK(),"2026-01-01"),1,2) => #ERROR
IF(WORKDAY_DIFF("x","2026-06-26"),1,2) => #ERROR
IF(WEEKDAY("x"),1,2) => 2
IF(TODAY()+1,1,2) => #ERROR
INT("2.5") => 2
ISERROR(BLANK()) => 0
ISERROR(IS_BEFORE("x","2026-01-01")) => 0
ISERROR(1,2) => 0
ISERROR(LEN(123)) => 1
IS_AFTER("2026-01-01") => #ERROR
IS_AFTER("2026-01-02","2026-01-01","month") => TRUE
IS_BEFORE("2026-01-01","x") => FALSE
IS_BEFORE("x","2026-01-01") => FALSE
IS_BEFORE("2026-01-01",5) => #ERROR
IS_BEFORE("2026-01-01","2026-01-01") => FALSE
IS_SAME("2026-07-01", "2026-07-01", "no-unit") => TRUE
IS_SAME(BLANK(), "2026-07-01") => #ERROR
IS_SAME("x","2026-01-01") => FALSE
IS_SAME(BLANK(),"2026-01-01") => #ERROR
IS_SAME(SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York"),"2025-12-31","day") => FALSE
IS_SAME("2026-01-01","2026-01-01","fortnight") => TRUE
IS_SAME("2026-01-01","2026-01-02","fortnight") => FALSE
IS_SAME("2026-01-01T01:00:00.000Z","2026-01-01T02:00:00.000Z") => FALSE
LEFT("abc", -1) =>
LEFT("abc", 99) => abc
LEFT("A😀BC", 2) => A😀
LEFT("abc", 0) =>
LEFT("abc", "bad") => #ERROR
LEFT(BLANK(), 3) => #ERROR
LEFT(123,1) => #ERROR
LEFT(BLANK(),1) => #ERROR
LEFT(TODAY(),2) => 20
LEFT("abc",-1) =>
LEFT("abc",1.9) => a
LEFT("abc") => a
LEFT("abc","2") => ab
LEN(123) => #ERROR
LEN(BLANK()) => #ERROR
LEN(TODAY()) => 24
LEN((1/0)&"") => 8
LEN((0/0)&"") => 3
LEN("ab","c") => 2
LEN("\\") => 1
LOG(8,2) => 3
LOG(1000) => 2.9999999999999996
LOG(0) => #ERROR
LOG(-1) => #ERROR
LOWER(5) => #ERROR
LOWER(BLANK()) => #ERROR
LOWER("AB",1) => ab
MAX(1,"5") => 1
MAX("a",1) => 1
MAX(-1,BLANK()) => -1
MAX(BLANK()) => 0
MAX() => 0
MAX(0/0,1) => #ERROR
MID("abc", 0, 1) =>
MID("abc",2,99) => bc
MID("A😀BC", 2, 2) => 😀B
MID("abc", 9, 2) =>
MID(123,1,1) => 1
MID("abc",0,1) =>
MID("abc",0,2) =>
MID("abc",-1,3) =>
MID("abc",2,-1) =>
MID("abc",2) => #ERROR
MIN("a",2) => 2
MIN("3",5) => 5
MIN(BLANK()) => 0
MIN(TRUE(),5) => 5
MINUTE("2026-07-01T12:34:56Z") => 34
MOD(-7,3) => 1
MOD(7,-3) => -1
MOD(-7,-3) => -1
MOD(7.5,2) => 1.5
MOD(7,3) => 1
MOD(BLANK(),3) => #ERROR
MONTH("2026-01-01T00:30:00+02:00") => 12
MONTH("not a date") => #ERROR
MONTH("06/2026") => #ERROR
MONTH(SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York")) => 12
NOT("a") => FALSE
NOT("0") => FALSE
NOT() => TRUE
NOT(1/0) => FALSE
NOT(0/0) => TRUE
NOT(LEN(123)) => #ERROR
ODD(0) => -1
ODD(2) => 3
ODD(-2) => -3
ODD(1) => 1
OR(TRUE(), ERROR()) => #ERROR
OR() => FALSE
OR(0/0,1) => TRUE
POWER("2",3) => 8
POWER(2,BLANK()) => #ERROR
REGEX_EXTRACT("abc","a(b)c") => b
REGEX_EXTRACT("abc","(a)(b)") => a
REGEX_EXTRACT("abc","b") => b
REGEX_EXTRACT("abc","(?:a)b") => ab
REGEX_EXTRACT(BLANK(),"a") => #ERROR
REGEX_EXTRACT("ac","a(b)?c") =>
REGEX_MATCH(12,"1") => #ERROR
REGEX_MATCH(BLANK(),"a") => #ERROR
REGEX_MATCH("a.b","a\.b") => TRUE
REGEX_MATCH("ab","a\.b") => FALSE
REGEX_MATCH("a\nb","a.b") => FALSE
REGEX_REPLACE("ab","a","[$0]") => [$0]b
REGEX_REPLACE("ab","a","[$&]") => [a]b
REGEX_REPLACE("ab","(a)","\\1x") => \1xb
REGEX_REPLACE("ab","z","y") => ab
REGEX_REPLACE("ab","[","y") => #ERROR
REGEX_REPLACE(12,"1","y") => #ERROR
REGEX_REPLACE("ab","(a)","$1x") => axb
REGEX_REPLACE("ab","(a)","$2") => $2b
REGEX_REPLACE("ab","(a)","$10") => a0b
REGEX_REPLACE("ab","(a)","$01") => ab
REGEX_REPLACE("ab","(a)","$20") => $20b
REGEX_REPLACE("abcdefghij","(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)","$10") => j
REGEX_REPLACE("abcdefghij","(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)","$11") => a1
REGEX_REPLACE("abcdefghij","(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)","$010") => a0
REGEX_REPLACE("abcdefghij","(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)","$00") => $00
REGEX_REPLACE("abcdefghij","(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)","$100") => j0
REPLACE("abc",0,1,"x") => xabc
REPLACE("abc",9,1,"x") => abcx
REPLACE("abc",2,0,"x") => axbc
REPLACE("abc",2,-1,"x") => axabc
REPLACE("abc",2,9,"x") => ax
REPLACE(12345,2,1,"x") => #ERROR
REPLACE(BLANK(),1,1,"x") => #ERROR
REPT(5,2) => 55
REPT("ab",2.7) => #ERROR
REPT("a",-1) =>
REPT("a") => #ERROR
REPT(BLANK(),2) => nullnull
REPT(TRUE(),2) => truetrue
REPT("a",0) =>
RIGHT("abc", 99) =>
RIGHT("abc", 4) =>
RIGHT("abc", 5) =>
RIGHT("abc", 3) => abc
RIGHT("abcdef", 99) =>
RIGHT("A😀BC", 3) => 😀BC
RIGHT("abc", 0) =>
RIGHT("abc",-1) =>
RIGHT("abc",0) =>
RIGHT("abc",1.9) => bc
RIGHT("abc") => c
RIGHT("a😀",1)="😀" => TRUE
ROUND(1.005,2) => 1
ROUND("2.5",0) => 3
ROUND(BLANK(),0) => #ERROR
ROUND("a",0) => #ERROR
ROUND(1/0,0)>5 => TRUE
ROUNDDOWN(1.9) => #ERROR
ROUNDDOWN(-1.9,0) => -1
ROUNDUP(1.1) => #ERROR
ROUNDUP(1.111,2) => 1.12
ROUNDUP(1250,-2) => 1300
SEARCH("2",123) => #ERROR
SEARCH("a",BLANK()) => #ERROR
SEARCH("a","abca",2) => 4
SEARCH("z","abc") => 0
SECOND("2026-07-01T12:34:56Z") => 56
SECOND("2026-06-24T01:02:03.900Z") => 3
SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York") => 2026-01-01T00:30:00.000Z
SQRT("9") => 3
SUBSTITUTE("abc", "a", "x", 0) => abc
SUBSTITUTE("gold mold", "old", "et") => get met
SUBSTITUTE("gold mold", "old", "et", 2) => gold met
SUBSTITUTE("gold mold", "old", "et", 9) => gold mold
SUBSTITUTE("a.a.a", ".", "$&", 2) => a.a$&a
SUBSTITUTE("aaa", "aa", "x") => xa
SUBSTITUTE("abc", "", "x") => abc
SUBSTITUTE(121,"1","x") => #ERROR
SUBSTITUTE("121",1,"x") => #ERROR
SUBSTITUTE(BLANK(),"a","b") =>
SUBSTITUTE("aaa","a","b",0) => aaa
SUBSTITUTE("aaa","a","b",2) => aba
SUBSTITUTE("aaa","a","b",9) => aaa
SUBSTITUTE("aaa","","b") => aaa
SUM() => 0
SUM("a",1) => 1
SUM(TRUE(),1) => 2
SUM(BLANK()) => 0
SUM("1,5",1) => 1
SUM(ERROR(),1) => #ERROR
SUM(0/0,1) => #ERROR
SWITCH(1, "1", "same") =>
SWITCH(ERROR(), 1, "one", "other") => other
SWITCH(2, 1, ERROR(), 2, "two", ERROR()) => two
SWITCH(9, 1, "one", 2, "two", "other") => other
SWITCH(9, 1, "one", 2, "two") =>
SWITCH(1,"1",7,8) => 8
SWITCH("a","A",7,8) => 8
SWITCH(BLANK(),"",7,8) => 8
SWITCH(1,2,3) =>
SWITCH(1,2) => 2
T(TODAY())=TODAY()&"" => TRUE
T("a") => a
T(TRUE()) =>
TIMESTR(SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York")) => 19:30:00
TIMESTR("2026-01-01T07:05:09.000Z") => 07:05:09
TIMESTR("x") => #ERROR
TIMESTR(SET_TIMEZONE(DATEADD("2026-01-01T00:30:00.000Z",0,"day"),"Europe/Paris")) => 01:30:00
TODAY()>BLANK() => #ERROR
TODAY()>=BLANK() => #ERROR
TODAY()=BLANK() => FALSE
TODAY()!=BLANK() => TRUE
TODAY()>"" => TRUE
TODAY()="" => FALSE
TODAY()=0 => FALSE
TODAY()>TRUE() => #ERROR
TODAY(1)=TODAY() => TRUE
TODAY()=TODAY()&"" => TRUE
TODAY()>=TODAY()&"" => TRUE
TODAY()&"" = DATESTR(NOW())&"T00:00:00.000Z" => TRUE
TODAY()+1=0 => #ERROR
TODAY()-TODAY() => #ERROR
TODAY()*1>5 => #ERROR
TONOW(DATEADD(NOW(),3,"days")) => 3 days
TRIM("  a  b  ") => a  b
TRIM(5) => #ERROR
TRIM(BLANK()) => #ERROR
TRUE() + 2 => 3
TRUE()!=1 => FALSE
TRUE()="1" => TRUE
TRUE()>FALSE() => TRUE
TRUE()>"a" => FALSE
TRUE()>0 => TRUE
TRUE()+1 => 2
TRUE()*2 => 2
TRUE()&"a" => TRUEa
TRUE(1) => TRUE
TRUE()=TRUE() => TRUE
UPPER(5) => #ERROR
UPPER(TODAY())=TODAY()&"" => TRUE
VALUE("1e2") => 12
VALUE("abc") => 0
VALUE("") => 0
VALUE("$1,234.50") => 1234.5
VALUE(" -12.5 ") => -12.5
VALUE(5) => #ERROR
VALUE(BLANK()) => #ERROR
VALUE("FT-3") => -3
VALUE("1e3") => 13
VALUE("-") => 0
VALUE("1-2") => -12
WEEKDAY(SET_TIMEZONE("2026-01-01T00:30:00.000Z","America/New_York")) => 3
WEEKDAY("2026-06-22","Sunday") => 1
WEEKDAY("2026-06-22","MONDAY") => 0
WEEKNUM("2021-01-01","Monday") => 53
WEEKNUM("2021-01-03","Monday") => 53
WEEKNUM("2021-01-04","Monday") => 1
WEEKNUM("2021-01-03") => 2
WEEKNUM("2026-12-31") => 1
WEEKNUM("2021-01-04","x") => #ERROR
WORKDAY("2026-06-27",1) => 2026-06-29T00:00:00.000Z
WORKDAY("2026-06-27",0) => 2026-06-27T00:00:00.000Z
WORKDAY("2026-06-27",-1) => 2026-06-26T00:00:00.000Z
WORKDAY("2026-06-24T15:00:00.000Z",1) => 2026-06-25T15:00:00.000Z
WORKDAY("2026-06-24",1,"2026-06-25") => 2026-06-26T00:00:00.000Z
WORKDAY("2026-06-24",1,"junk") => #ERROR
WORKDAY_DIFF("2026-06-27","2026-06-28") => 0
WORKDAY_DIFF("2026-06-26","2026-06-29") => 2
WORKDAY_DIFF("2026-06-29","2026-06-26") => -2
WORKDAY_DIFF("2026-06-24","2026-06-26","2026-06-25") => 2
WORKDAY_DIFF("x","2026-06-26") => #ERROR
XOR() => FALSE
XOR("a",1) => FALSE
XOR(1) => TRUE
XOR(0/0,1) => TRUE
YEAR("2025-02-29") => #ERROR
YEAR("2026-01-01T00:30:00+02:00") => 2025
YEAR("2024-02-29") => 2024
YEAR(BLANK()) => #ERROR
YEAR() => #ERROR
YEAR(5) => #ERROR
DATETIME_FORMAT("June 24, 2026 17:00 EST","HH:mm") => 22:00
DATETIME_FORMAT("June 24, 2026 17:00 GMT+2","HH:mm") => 15:00
DATETIME_FORMAT("June 24, 2026 17:00 +02:00","HH:mm") => 15:00
DATETIME_FORMAT("Wed Jun 24 2026 17:00:00 GMT-0400 (Eastern Daylight Time)","HH:mm") => 21:00
DATETIME_FORMAT("Wed, 24 Jun 2026 17:00:00 +0200","HH:mm") => 15:00
DATETIME_FORMAT(DATETIME_PARSE("10:00","HH:mm"),"HH:mm") => 10:00
DATESTR(DATETIME_PARSE("10:00","HH:mm"))=DATESTR(TODAY()) => TRUE
DATETIME_FORMAT(DATETIME_PARSE("March","MMMM"),"MM-DD") => 03-01
LEN(REPT("a",100000)) => 100000
DATESTR(WORKDAY("2026-01-01",3000)) => 2037-07-02
WORKDAY_DIFF("1900-01-01","2100-01-01") => 52180
REGEX_REPLACE("aba","a","$$") => $b$
REGEX_REPLACE("abc","","-") => -a-b-c-
DATETIME_FORMAT(SET_LOCALE("2026-07-10","fr"),"MMMM") => juillet
DATETIME_FORMAT(SET_TIMEZONE("1900-06-01T12:00:00Z","Europe/Paris"),"HH:mm Z") => 12:09 +00:09
IF(LEN(5),1,2) => #ERROR
NOT(LEN(5)>3) => TRUE
3>LEN(5) => TRUE
LEN(5)<3 => #ERROR
LEN(5)>"Error" => TRUE
LEN(5)>"F" => FALSE
LEN(5)!="a" => TRUE
LEN(5)!=BLANK() => TRUE
LEN(5)!=3 => #ERROR
LEN(5)=3 => #ERROR
COUNTA(ABS(LEN(5))) => 1
COUNTA(AND(LEN(5))) => 1
COUNTA(IF(1,LEN(5))) => 1
COUNTA(IF(LEN(5),1,2)) => #ERROR
COUNTA(LEN(5)&"a") => 1
COUNTA(LEN(5)+1) => 1
COUNTA(LEN(5)<3) => 1
COUNTA(-LEN(5)) => #ERROR
COUNTA("5"*2) => #ERROR
COUNTA(ABS("5"*2)) => #ERROR
COUNTA(IF(TODAY(),1,2)) => #ERROR
ISERROR() =>
CREATED_TIME()+1 => #ERROR
IF(CREATED_TIME()+1,1,2) => 2
IF(CREATED_TIME()*2,1,2) => #ERROR
IF(CREATED_TIME(),1,2) => 1
CREATED_TIME()>5 => FALSE
CREATED_TIME()<BLANK() => FALSE
TODAY()>5 => #ERROR
TODAY()!=5 => #ERROR
TODAY()!="" => TRUE
IF(TODAY()+CREATED_TIME(),1,2) => 2
IF(WORKDAY("2026-01-01",5),1,2) => 1
IF(T(TODAY()),1,2) => 1
IF(VALUE(TODAY()),1,2) => 2
IF(ABS(BLANK()),1,2) => 2
IF(ABS(0/0),1,2) => #ERROR
IF(INT(TRUE()),1,2) => 2
IF(SQRT(FALSE()),1,2) => 2
IF(SQRT(1/0),1,2) => 1
IF(LOG(0),1,2) => 1
IF(LOG(8,BLANK()),1,2) => 2
IF(ROUND(2.5,BLANK()),1,2) => 2
IF(ROUNDUP(BLANK(),0),1,2) => 2
IF(MOD(BLANK(),3),1,2) => 2
IF(MOD(1/0,3),1,2) => 2
IF(EXP(BLANK()),1,2) => #ERROR
IF(EVEN(TRUE()),1,2) => #ERROR
IF(POWER(2,BLANK()),1,2) => #ERROR
IF(POWER(-8,1/3),1,2) => #ERROR
CEILING(5,BLANK()) => 0
CEILING(5,TRUE()) => 5
IF(FLOOR(5,BLANK()),1,2) => #ERROR
LEFT("abc",BLANK()) => abc
LEFT("abc",0/0) => #ERROR
RIGHT("abc",BLANK()) =>
RIGHT("abc",0/0) => #ERROR
RIGHT(BLANK(),1) =>
RIGHT(5,1) => #ERROR
MID("abc",1.9,1.9) => ab
MID("abcdef",2.5,2.5) => bcd
MID("abc",BLANK(),1) =>
MID("abc",2,BLANK()) => bc
MID("abc",1,0/0) => #ERROR
MID(BLANK(),1,2) => 2
MID(TRUE(),1,2) => 2
MID("abc","a",1) => 1
REPLACE("abc",-1,1,"x") => xc
REPLACE("abcdef",-1,3,"x") => xbcdef
REPLACE("abc",BLANK(),1,"b") => babc
REPLACE("abc",1,TRUE(),"b") => babc
REPLACE("abc",1,0/0,"b") => #ERROR
SUBSTITUTE("aaa","a","b","2") => #ERROR
SUBSTITUTE("aaa","a","b",BLANK()) => #ERROR
SUBSTITUTE("aaa","a","b",1.9) => aaa
SUBSTITUTE("aaa","a","b",0/0) => aaa
SUBSTITUTE("a5",0,"b") => a5
SUBSTITUTE(0,"a","b") => 0
SUBSTITUTE(FALSE(),"a","b") => FALSE
FIND("a",0) =>
FIND("a",FALSE()) =>
FIND(BLANK(),"a5") => 0
REGEX_REPLACE("ab","(?P<x>a)","$<x>$<y>-") => a-b
ENCODE_URL_COMPONENT("a!'()*~-_.") => a%21%27%28%29%2a~-_.
ENCODE_URL_COMPONENT(TODAY()) => #ERROR
IF(ARRAYCOMPACT(""),1,2) => 2
NOT(ARRAYCOMPACT("")) => FALSE
ARRAYSLICE("a") => #ERROR
DATEADD("2026-01-01","a","day") => 2026-01-01T00:00:00.000Z
DATEADD("2026-01-01",BLANK(),"day") => 2026-01-01T00:00:00.000Z
DATEADD("2026-01-01",0/0,"day") => 2026-01-01T00:00:00.000Z
IF(DATETIME_DIFF(0,"2026-01-01","days"),1,2) => 1
IF(DATETIME_DIFF(0/0,"2026-01-01","days"),1,2) => 2
WORKDAY("2026-01-01",0/0) => #ERROR
WORKDAY_DIFF("2026-06-24","2026-06-26","") => #ERROR
DATETIME_FORMAT("2026-07-04","zzz") => UTCUTC
ABS("0x3") => 0
SUM("0x3",1) => 1
SUM("1e1",1) => 11
SUM(" ",1) => #ERROR
"0x3"+1 => 4
LEFT("abc"," ") => abc
CEILING(17,2.9) => 17
CEILING(17,2.5) => 18
CEILING(1.1,0.25) => 1.3
CEILING(1.01,0.05) => 1.05
CEILING(5.1,10.5) => 10
CEILING(-17,2.9) => -15
FLOOR(17,2.9) => 15
FLOOR(-1.1,0.25) => -1.3
REPT("a",-2) => #ERROR
FIND("a","banana","3x") => 2
FIND("a","banana",2.5) => 2
MID("abcdef",-2,2) => de
MID(ARRAYUNIQUE("abc"),1,2) => 2
WORKDAY("2026-01-01","3x") => 2026-01-06T00:00:00.000Z
WORKDAY("2026-01-01","x3") => #ERROR
WORKDAY("2026-01-01",WORKDAY("2026-01-01",0))=WORKDAY("2026-01-01",2026) => TRUE
DATEADD("2026-01-01","0x3","day") => 2026-01-04T00:00:00.000Z
DATEADD("2026-01-01",ARRAYUNIQUE("5"),"day") => 2026-01-01T00:00:00.000Z
DATEADD("2026-07-04",1,"W") => 2026-07-04T00:00:00.000Z
DATEADD("2026-07-04",1,"isoWeek") => 2026-07-04T00:00:00.000Z
DATEADD("2026-01-01",1/0,"day") => Invalid date
DATEADD("2026-01-01",300000,"year") => Invalid date
DATESTR(DATEADD("2026-01-01",1/0,"day")) => -0NaN--NaN--NaN
ISERROR(DATEADD("2026-01-01",1/0,"day")) => 0
DATEADD(DATEADD("2026-01-01",1/0,"day"),1,"day") => null
WORKDAY(DATEADD("2026-01-01",1/0,"day"),1) => #ERROR
DATEADD("2026-01-01",1/0,"day")>"abc" => FALSE
DATEADD("2026-01-01",1/0,"day")>"2026" => TRUE
IS_SAME("2026-07-04","2026-07-04","D") => FALSE
IS_SAME("2026-07-04","2026-07-04","date") => FALSE
IS_SAME("2026-07-04","2026-07-04","d") => TRUE
YEAR("130509") => 130509
YEAR("202607") => 202607
DATETIME_PARSE("Saturday 2025","dddd YYYY") => 2025-01-04T00:00:00.000Z
TODAY()<"abc" => FALSE
TODAY()>"abc" => FALSE
"abc">=TODAY() => FALSE
DATETIME_PARSE("2026-06-01")>"" => TRUE
DATETIME_PARSE("2026-06-01")>"1/1/2027" => TRUE
DATETIME_PARSE("2026-06-01")>"6/1/2020" => FALSE
ISERROR(IF(LEN(5)+"a",1,2)) => 0
ISERROR(IF(LEN(5)+1,1,2)) => 1
ARRAYCOMPACT("")+1 => TRUE
1-ARRAYCOMPACT("") => TRUE
1/ARRAYCOMPACT("") => #ERROR
ARRAYCOMPACT("")=0 => TRUE
ARRAYCOMPACT("")<1 => #ERROR
ARRAYCOMPACT("")+"5" => 5
ARRAYCOMPACT("")="" => TRUE
ARRAYCOMPACT("")!=BLANK() => TRUE
-ARRAYCOMPACT("") =>
IF(ABS(ARRAYCOMPACT("")),1,2) => 2
DATETIME_FORMAT(SET_LOCALE("2026-07-04T15:05:09Z","ja"),"LLLL") => 2026年7月4日午後3時5分 土曜日
DATETIME_FORMAT(SET_LOCALE("2026-07-04","ar"),"LL") => ٤ تموز يوليو ٢٠٢٦
DATETIME_FORMAT(SET_LOCALE("2026-07-04T15:05:09Z","tr"),"Do MMMM A") => 4'üncü Temmuz PM
DATETIME_FORMAT(SET_LOCALE("2026-07-04","fr"),"Do MMMM") => 4 juillet
DATETIME_FORMAT(SET_LOCALE("2026-07-04","sv"),"Do dd") => 4e lö
DATETIME_FORMAT(SET_LOCALE("2026-07-03","uk"),"dddd") => п’ятниця
DATETIME_FORMAT(SET_LOCALE("2026-07-04","ru"),"D MMMM") => 4 Июля
DATETIME_FORMAT(SET_LOCALE("2026-07-04","de-ch"),"MMMM") => Juli
DATETIME_FORMAT(SET_LOCALE("2026-07-04","kn"),"MMMM") => July
DATETIME_FORMAT(SET_LOCALE("2026-07-04","lt"),"D [d.] MMMM") => 4 d. liepos
DATETIME_FORMAT(SET_LOCALE("2026-07-04","lt"),"MMMM") => liepa
FROMNOW(SET_LOCALE(DATEADD(NOW(),2,"minutes"),"sr")) => 2 minute
FROMNOW(SET_LOCALE(DATEADD(NOW(),1,"hours"),"bs")) => jedan sat
DATETIME_PARSE("4 srpnja 2026","D MMMM YYYY","hr") => 2026-07-04T00:00:00.000Z
DATETIME_PARSE("4 juillet 2026","D MMMM YYYY","fr") => 2026-07-04T00:00:00.000Z
ARRAYUNIQUE(DATETIME_PARSE("2026-01-01"))&"" => Thu Jan 01 2026 00:00:00 GMT+0000
ARRAYJOIN(ARRAYUNIQUE(DATETIME_PARSE("2026-01-01"))) => Thu Jan 01 2026 00:00:00 GMT+0000
ARRAYUNIQUE(DATETIME_PARSE("2026-01-01"))="2026-01-01T00:00:00.000Z" => FALSE
DATETIME_PARSE("2026-01-01")<ARRAYUNIQUE("2030-01-01") => FALSE
DATETIME_PARSE("2026-01-01")<ARRAYUNIQUE("U") => TRUE
ARRAYUNIQUE(DATETIME_PARSE("2026-01-01"))=DATETIME_PARSE("2026-01-01") => FALSE
ARRAYUNIQUE(DATETIME_PARSE("2026-01-01"))<5 => #ERROR
DATEADD("a",1,"day")="Invalid date" => TRUE
"J">DATEADD("a",1,"day") => TRUE
"I">DATEADD("a",1,"day") => FALSE
DATEADD("a",1,"day")!=BLANK() => TRUE
DATEADD("a",1,"day")<DATETIME_PARSE("2026-01-01") => #ERROR
DATETIME_DIFF(DATEADD("a",1,"day"),DATETIME_PARSE("2026-01-01"),"days") => #ERROR
T(5)!=BLANK() => TRUE
LEFT("")!=BLANK() => FALSE
RIGHT("")!=BLANK() => FALSE
RIGHT(FALSE())!=BLANK() => FALSE
RIGHT("abc",9)!=BLANK() => TRUE
RIGHT(5)=0 => #ERROR
LEFT(5)!="" => TRUE
RIGHT(5)!="" => #ERROR
FIND("a",5)!="" => #ERROR
REPT("a",-2)!="" => #ERROR
REPT("a","x")!="" => TRUE
REPT("a",TRUE())!="" => #ERROR
SWITCH(ARRAYCOMPACT(""),1,2)!="" => TRUE
DAY(5) => 5
DAY(0) => 31
DAY(-1) => #ERROR
DAY(60) => 1
DAY(61) => 1
DAY(45000) => 15
DAY("45000") => 15
DAY("2026-02-30") => 2
DAY("2026-06-24x") => #ERROR
DAY("2026-06-24T23:00:00.000-0800") => 25
IF(DAY(BLANK()),1,2) => 2
IF(DAY("x"),1,2) => #ERROR
FIND(TRUE(),"xtrue") => 2
FIND(BLANK(),"xnull") => 2
FIND("5",ARRAYUNIQUE(5)) => 0
FIND(5,ARRAYUNIQUE(5)) => 1
CEILING(5,ARRAYUNIQUE("")) => 0
CEILING(5,ARRAYUNIQUE(TRUE())) => #ERROR
LEFT("abc",ARRAYUNIQUE("")) => abc
REPT(ARRAYUNIQUE(TRUE()),2) => truetrue
ARRAYSLICE(ARRAYUNIQUE("a"),TRUE()) => a
ARRAYSLICE(ARRAYUNIQUE("a"),1,BLANK()) =>
DATETIME_DIFF(ARRAYUNIQUE(2027),"2026-01-01","days") => 365
VALUE(DATEADD("a",1,"day")) => 0
DATETIME_PARSE("2026-01-01","YYYY-MM-DD","xx") => #ERROR
DATETIME_PARSE("2026-01-01","YYYY-MM-DD","") => 2026-01-01T00:00:00.000Z
DATETIME_PARSE(DATETIME_PARSE("2026-01-01")) => #ERROR
DATETIME_PARSE(DATETIME_PARSE("2026-01-01"),"YYYY-MM-DD") => #ERROR
DATETIME_PARSE(ARRAYUNIQUE("2026-01-01")) => #ERROR
DATETIME_FORMAT(SET_LOCALE(SET_LOCALE("2026-07-01","fr"),"xx"),"MMMM") => juillet
DATETIME_FORMAT(SET_LOCALE(SET_LOCALE("2026-07-01","fr"),BLANK()),"MMMM") => July
`

// The records those of LIVE_FIELD_FORMULAS were asked of, in its order: every
// kind of cell filled, empty, holding a comma or quotes, and looked up.
export const LIVE_ITEMS = [
  {
    Name: 'full',
    Due: '2026-07-02',
    When: '2026-07-02T09:30:00.000Z',
    'When NY': '2026-07-02T09:30:00.000Z',
    Num: 5,
    Done: true,
    Stars: 3,
    Status: 'Open',
    Tags: ['red', 'blue'],
    Release: ['A'],
    Att: 'w3c_home.png',
  },
  { Name: 'zero', Due: '2026-06-01', Num: 0, Tags: ['a, b'], Release: ['A', 'B'] },
  {
    Name: 'late',
    When: '2026-07-02T02:00:00.000Z',
    'When NY': '2026-07-02T02:00:00.000Z',
    Num: -2,
    Status: 'Done',
    Tags: ['blue'],
    Release: ['A', 'x "q" y', 'C'],
  },
  { Name: 'quoted', Due: '2026-07-03', Release: ['x "q" y'] },
  { Name: 'other', Num: 7.5, Release: ['C'] },
  { Name: 'empty' },
]

export const LIVE_RELEASES = [
  { Name: 'A', Date: '2026-07-02', Size: 7, Kind: 'big', Labels: ['p', 'q, r'], Ok: true },
  { Name: 'B', Date: '2026-08-01', Size: 3, Kind: 'big' },
  { Name: 'x "q" y', Size: 0 },
  { Name: 'C' },
]

// The same on 2026-12-23 of formulas that name a field, in a base made for it:
// the answer for each of LIVE_ITEMS in turn.
export const LIVE_FIELD_FORMULAS = String.raw`
{Due}<="2026-07-02" => FALSE | TRUE | TRUE | FALSE | TRUE | TRUE
{Due}<"2026-07-02" => FALSE | TRUE | TRUE | FALSE | TRUE | TRUE
{Due}<TODAY() => TRUE | TRUE | TRUE | TRUE | TRUE | TRUE
{Due}>TODAY() => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
{Due}!=BLANK() => TRUE | TRUE | TRUE | TRUE | TRUE | TRUE
{Due}!="" => TRUE | TRUE | FALSE | TRUE | FALSE | FALSE
IS_BEFORE({Due},"2026-07-02") => FALSE | TRUE | FALSE | FALSE | FALSE | FALSE
IS_AFTER({Due},"2026-06-15") => TRUE | FALSE | FALSE | TRUE | FALSE | FALSE
IS_SAME({Due},"2026-07-02") => TRUE | FALSE | FALSE | FALSE | FALSE | FALSE
IS_SAME({Due},"2026-07-02","day") => TRUE | FALSE | FALSE | FALSE | FALSE | FALSE
DATETIME_DIFF({Due},"2026-07-01","days") => 1 | -30 | #ERROR | 2 | #ERROR | #ERROR
DATEADD({Due},1,"days") => 2026-07-03T00:00:00.000Z | 2026-06-02T00:00:00.000Z | null | 2026-07-04T00:00:00.000Z | null | null
DATETIME_FORMAT({When NY},"HH:mm") => 05:30 | #ERROR | 22:00 | #ERROR | #ERROR | #ERROR
{Done}!=BLANK() => TRUE | TRUE | TRUE | TRUE | TRUE | TRUE
{Release} => A | A, B | A, "x ""q"" y", C | "x ""q"" y" | C |
LEN({Release}) => 1 | 4 | 17 | 11 | 1 | 0
ARRAYJOIN({Release},"/") => A | A, B | A, "x ""q"" y", C | "x ""q"" y" | C |
{Release size} => 7 | 73 | 70 | 0 |  |
{Release size}>5 => TRUE | #ERROR | #ERROR | FALSE | FALSE | FALSE
{Release size}<5 => FALSE | #ERROR | #ERROR | TRUE | TRUE | TRUE
SUM({Release size}) => 7 | 10 | 7 | 0 | 0 | 0
MAX({Release size}) => 7 | 7 | 7 | 0 | 0 | 0
AVERAGE({Release size}) => 7 | 5 | 3.5 | 0 | #ERROR | #ERROR
{Release size}!=BLANK() => TRUE | TRUE | TRUE | TRUE | FALSE | FALSE
COUNTA({Release size}) => 1 | 2 | 2 | 1 | 0 | 0
COUNT({Release size}) => 1 | 2 | 2 | 1 | 0 | 0
COUNTALL({Release size}) => 1 | 2 | 2 | 1 | 1 | 1
NOT({Release size}) => FALSE | FALSE | FALSE | FALSE | TRUE | TRUE
LEN({Release size}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
{Release date} => 2026-07-02T00:00:00.000Z | 2026-07-02T00:00:00.000Z2026-08-01T00:00:00.000Z | 2026-07-02T00:00:00.000Z |  |  |
{Release date}="2026-07-02" => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
{Release date}="2026-07-02T00:00:00.000Z" => TRUE | FALSE | TRUE | FALSE | FALSE | FALSE
IS_SAME({Release date},"2026-07-02") => TRUE | #ERROR | TRUE | FALSE | FALSE | FALSE
DATETIME_FORMAT({Release date},"YYYY-MM-DD") => 2026-07-02 | #ERROR | 2026-07-02 | #ERROR | #ERROR | #ERROR
YEAR({Release date}) => 2026 | #ERROR | 2026 | #ERROR | #ERROR | #ERROR
{Release date}<TODAY() => TRUE | #ERROR | TRUE | TRUE | TRUE | TRUE
DATEADD({Release date},1,"days") => 2026-07-03T00:00:00.000Z | #ERROR | 2026-07-03T00:00:00.000Z | null | null | null
ARRAYJOIN({Release date},"/") => 2026-07-02T00:00:00.000Z | 2026-07-02T00:00:00.000Z/2026-08-01T00:00:00.000Z | 2026-07-02T00:00:00.000Z |  |  |
{Tags} => red, blue | "a, b" | blue |  |  |
LEN({Tags}) => 9 | 6 | 4 | 0 | 0 | 0
ARRAYJOIN({Tags},"/") => red, blue | "a, b" | blue |  |  |
ARRAYJOIN({Tags}) => red, blue | "a, b" | blue |  |  |
ARRAYUNIQUE({Tags}) => red, blue | "a, b" | blue |  |  |
ARRAYCOMPACT({Tags}) => red, blue | "a, b" | blue |  |  |
ARRAYJOIN(ARRAYSLICE({Tags},1,1),"/") => red, blue | "a, b" | blue |  |  |
LEN(ARRAYJOIN({Tags},"")) => 9 | 6 | 4 | 0 | 0 | 0
{Stars}!=BLANK() => TRUE | TRUE | TRUE | TRUE | TRUE | TRUE
{When}!=BLANK() => TRUE | TRUE | TRUE | TRUE | TRUE | TRUE
HOUR({When NY}) => 5 | #ERROR | 22 | #ERROR | #ERROR | #ERROR
DAY({When NY}) => 2 | #ERROR | 1 | #ERROR | #ERROR | #ERROR
DATESTR({When NY}) => 2026-07-02 | #ERROR | 2026-07-01 | #ERROR | #ERROR | #ERROR
WEEKDAY({When NY}) => 4 | #ERROR | 3 | #ERROR | #ERROR | #ERROR
DATETIME_FORMAT({When NY},"YYYY-MM-DD HH:mm Z z") => 2026-07-02 05:30 -04:00 EDT | #ERROR | 2026-07-01 22:00 -04:00 EDT | #ERROR | #ERROR | #ERROR
IS_SAME({When NY},"2026-07-01","day") => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
IS_SAME({When NY},{When},"day") => TRUE | FALSE | TRUE | FALSE | FALSE | FALSE
DATEADD({When NY},1,"days") => 2026-07-03T09:30:00.000Z | null | 2026-07-03T02:00:00.000Z | null | null | null
DATETIME_FORMAT(DATEADD({When NY},1,"days"),"HH:mm") => 05:30 | #ERROR | 22:00 | #ERROR | #ERROR | #ERROR
DATETIME_DIFF({When NY},"2026-07-02","hours") => 9 | #ERROR | 2 | #ERROR | #ERROR | #ERROR
TIMESTR({When NY}) => 05:30:00 | #ERROR | 22:00:00 | #ERROR | #ERROR | #ERROR
DATEADD({Due},1,"days")&"x" => 2026-07-03T00:00:00.000Zx | 2026-06-02T00:00:00.000Zx | nullx | 2026-07-04T00:00:00.000Zx | nullx | nullx
DATEADD("x",1,"days") => null | null | null | null | null | null
DATEADD("",1,"days") => null | null | null | null | null | null
IS_AFTER({Due},{When}) => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
IS_SAME({Due},{When}) => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
DATETIME_DIFF(TODAY(),{Due},"days")>0 => TRUE | TRUE | FALSE | TRUE | FALSE | FALSE
IF({Due}<TODAY(),"late","ok") => late | late | late | late | late | late
IF(AND({Due},{Due}<TODAY()),"late","ok") => late | late | ok | late | ok | ok
LEN({Due}) => 24 | 24 | 0 | 24 | 0 | 0
{Release name} => A | AB | Ax "q" yC | x "q" y | C |
ARRAYJOIN({Release name}) => A | A,B | A,x "q" y,C | x "q" y | C |
FIND("A",{Release name}) => 1 | 0 | 0 | 0 | 0 |
LEN({Release name}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | 0
LOWER({Release name}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR |
COUNTA({Release name}) => 1 | 2 | 3 | 1 | 1 | 0
ARRAYJOIN(ARRAYUNIQUE({Release kind}),"/") => big | big, big | big |  |  |
ARRAYUNIQUE({Release kind}) => big | big, big | big |  |  |
ARRAYUNIQUE({Release kind})="big" => TRUE | FALSE | TRUE | FALSE | FALSE | FALSE
LEN(ARRAYUNIQUE({Release kind})) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
{Release labels} => p, "q, r" | p, "q, r" | p, "q, r" |  |  |
ARRAYJOIN({Release labels},"/") => p, "q, r" | p, "q, r" | p, "q, r" |  |  |
{Release ok} => TRUE | TRUEFALSE | TRUEFALSEFALSE | FALSE | FALSE |
{Release ok}=1 => TRUE | FALSE | FALSE | FALSE | FALSE | FALSE
COUNTA({Release ok}) => 1 | 2 | 3 | 1 | 1 | 0
ARRAYJOIN({Release ok},"/") => TRUE | TRUE/FALSE | TRUE/FALSE/FALSE | FALSE | FALSE |
ARRAYCOMPACT({Release size}) => 7 | 73 | 70 | 0 |  |
ARRAYFLATTEN({Release size}) => 7 | 73 | 70 | 0 |  |
SUM(ARRAYCOMPACT({Release size})) => 7 | 10 | 7 | 0 | 0 | 0
COUNTALL({Release size},1) => 2 | 3 | 3 | 2 | 2 | 2
{Release size}="7, 3" => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
{Release size}!=7 => FALSE | #ERROR | #ERROR | TRUE | TRUE | TRUE
{Release size}&"x" => 7x | 73x | 70x | 0x | x | x
"x"&{Release size} => x7 | x73 | x70 | x0 | x | x
CONCATENATE({Release size},"x") => 7x | 73x | 70x | 0x | x | x
MIN({Release size}) => 7 | 3 | 0 | 0 | 0 | 0
VALUE({Release size}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
-{Release size} => #ERROR | #ERROR | #ERROR | #ERROR | 0 | 0
AND({Release size},1) => TRUE | TRUE | FALSE | FALSE | FALSE | FALSE
T({Release size}) =>  |  |  |  |  |
SWITCH({Release size},7,"seven","other") => seven | #ERROR | #ERROR | other | other | other
LEFT({Att},14) => w3c_home.png ( |  |  |  |  |
RIGHT({Att},1) => ) |  |  |  |  |
IS_BEFORE({Due},{Release date}) => FALSE | #ERROR | FALSE | FALSE | FALSE | FALSE
{Due}={Release date} => TRUE | FALSE | FALSE | FALSE | TRUE | TRUE
DATETIME_DIFF({Due},{Release date},"days") => 0 | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
SET_TIMEZONE({Due},"America/New_York") => 2026-07-02T00:00:00.000Z | 2026-06-01T00:00:00.000Z | null | 2026-07-03T00:00:00.000Z | null | null
FROMNOW({Due})="" => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
ISERROR(DATEADD({Due},1,"days")) => 0 | 0 | 0 | 0 | 0 | 0
DATEADD({Due},1,"days")=BLANK() => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
SET_TIMEZONE("x","America/New_York") => null | null | null | null | null | null
SET_LOCALE("x","fr") => null | null | null | null | null | null
{Tags}&"x" => red, bluex | "a, b"x | bluex | x | x | x
SUBSTITUTE({Tags},"red","z") => z, blue | "a, b" | blue |  |  |
ARRAYJOIN({Tags},{Tags}) => red, blue | "a, b" | blue |  |  |
ARRAYFLATTEN({Tags}) => red, blue | "a, b" | blue |  |  |
ARRAYSLICE({Tags},1,1) => red, blue | "a, b" | blue |  |  |
{Stars}*2 => 6 | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
{Done}*2 => 2 | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
FIND("q",{Release name}) => 0 | 0 | 0 | 0 | 0 |
FIND("B",{Release name}) => 0 | 2 | 0 | 0 | 0 |
FIND("C",{Release name}) => 0 | 0 | 3 | 0 | 1 |
SEARCH("A",{Release name}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | 0
SEARCH("q",{Release name}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | 0
SEARCH("B",{Release name}&"") => 0 | 2 | 0 | 0 | 0 | 0
REGEX_MATCH({Release name},"A") => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | FALSE
SUBSTITUTE({Release name},"A","z") => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR |
LEFT({Release name},1) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR |
TRIM({Release name}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR |
DATETIME_FORMAT(DATEADD({When NY},6,"months"),"HH:mm Z") => 05:30 -05:00 | #ERROR | 22:00 -05:00 | #ERROR | #ERROR | #ERROR
DATETIME_FORMAT({When NY},"HH:mm Z") => 05:30 -04:00 | #ERROR | 22:00 -04:00 | #ERROR | #ERROR | #ERROR
LOWER({Release name})="a" => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | FALSE
SEARCH("2026",{Release date}) => #ERROR | #ERROR | #ERROR | 0 | 0 | 0
SEARCH("7",{Release size}) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
XOR({Release size},1) => FALSE | TRUE | FALSE | TRUE | TRUE | TRUE
AND({Release ok}) => TRUE | FALSE | FALSE | FALSE | FALSE | FALSE
NOT({Release ok}) => FALSE | FALSE | FALSE | FALSE | FALSE | TRUE
ARRAYJOIN({Release kind},"/") => big | big, big | big |  |  |
CONCATENATE({Release name}) => A | AB | Ax "q" yC | x "q" y | C |
IS_SAME({When NY},"2026-07-02","day") => FALSE | FALSE | TRUE | FALSE | FALSE | FALSE
SUM({Release ok}) => 1 | 1 | 1 | 0 | 0 | 0
SUM({Num},{Release size}) => 12 | 10 | 5 | 0 | 7.5 | 0
MAX({Num},{Release size}) => 7 | 7 | 7 | 0 | 7.5 | 0
{Due}="2026-07-02" => FALSE | FALSE | FALSE | FALSE | FALSE | FALSE
{Num}!=BLANK() => TRUE | TRUE | TRUE | FALSE | TRUE | FALSE
{Num}*2 => 10 | 0 | -4 | 0 | 15 | 0
IF({Due},1,2) => 1 | 1 | 2 | 1 | 2 | 2
{Done}&"x" => TRUEx | x | x | x | x | x
COUNTA({Tags}) => 1 | 1 | 1 | 0 | 0 | 0
FIND("blue",{Tags}) => 6 | 0 | 1 |  |  |
YEAR({Due}) => 2026 | 2026 | #ERROR | 2026 | #ERROR | #ERROR
{Release kind}="big" => TRUE | FALSE | TRUE | FALSE | FALSE | FALSE
ROUND({Release size}) => 7 | #ERROR | #ERROR | 0 | #ERROR | #ERROR
{Release size}={Release size} => TRUE | TRUE | TRUE | TRUE | TRUE | TRUE
IF(DATEADD({Due},1,"days"),1,2) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
IF(TODAY(),1,2) => #ERROR | #ERROR | #ERROR | #ERROR | #ERROR | #ERROR
IF({When},1,2) => 1 | 2 | 1 | 2 | 2 | 2
`
