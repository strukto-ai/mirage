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
// Locale data adapted from Moment.js 2.11.2, Copyright (c) 2011-2016 Tim Wood,
// Iskren Chernev, Moment.js contributors, MIT licensed; see
// licenses/third_party/moment.txt.

import moment from 'moment-timezone'
import type { LocaleSpecification, Moment } from 'moment-timezone'
// Moment finds a language by its path, which a bundle has none of.
import 'moment/min/locales.js'

// Airtable runs Moment 2.11.2: these are the locales it has, and below them what
// each says otherwise than the Moment installed here.
const KNOWN = new Set(
  (
    'af ar ar-ma ar-sa ar-tn az be bg bn bo br bs ca cs cv cy da de de-at dv el en en-au en-ca ' +
    'en-gb en-ie en-nz eo es et eu fa fi fo fr fr-ca fr-ch fy gd gl he hi hr hu hy-am id is it ja ' +
    'jv ka kk km ko lb lo lt lv me mk ml mr ms ms-my my nb ne nl nn pl pt pt-br ro ru se si sk sl ' +
    'sq sr sr-cyrl sv sw ta te th tl-ph tlh tr tzl tzm tzm-latn uk uz vi zh-cn zh-tw'
  ).split(' '),
)

// Changes to a long format are laid over those the locale has.
interface Changes extends Pick<
  LocaleSpecification,
  | 'months'
  | 'monthsShort'
  | 'weekdays'
  | 'weekdaysShort'
  | 'weekdaysMin'
  | 'relativeTime'
  | 'week'
  | 'meridiem'
  | 'meridiemParse'
  | 'isPM'
  | 'ordinal'
> {
  longDateFormat?: Record<string, string>
  postformat?: (s: string) => string
  preparse?: (s: string) => string
  monthsParseExact?: boolean
  weekdaysParseExact?: boolean
}

function names(list: string): string[] {
  return list.split('_')
}

// How most languages read half a day, which some have since given words of their own.
const LATIN: Changes = {
  meridiemParse: /[ap]\.?m?\.?/i,
  isPM: (s) => s.toLowerCase().startsWith('p'),
}

const AM_PM: Changes = {
  ...LATIN,
  meridiem: (hours, _, lower) => {
    const half = hours < 12 ? 'am' : 'pm'
    return lower ? half : half.toUpperCase()
  },
}

const LOOSE: Changes = { monthsParseExact: false, weekdaysParseExact: false }

function counted(forms: string): (n: number) => string {
  const [one, few, many] = names(forms)
  return (n) => `${String(n)} ${(n === 1 ? one : n > 1 && n < 5 ? few : many) ?? ''}`
}

// It takes what the number counts, a day of the month going without a suffix there.
const turkish = moment.localeData('tr') as { ordinal: (n: number, of: string) => string }
const ukrainian = moment.localeData('uk')

const CHANGED: Record<string, Changes> = {
  af: { monthsShort: names('Jan_Feb_Mar_Apr_Mei_Jun_Jul_Aug_Sep_Okt_Nov_Des') },
  ar: {
    months: names(
      'كانون الثاني يناير_شباط فبراير_آذار مارس_نيسان أبريل_أيار مايو_حزيران يونيو_تموز يوليو_آب أغسطس_أيلول سبتمبر_تشرين الأول أكتوبر_تشرين الثاني نوفمبر_كانون الأول ديسمبر',
    ),
    monthsShort: names(
      'كانون الثاني يناير_شباط فبراير_آذار مارس_نيسان أبريل_أيار مايو_حزيران يونيو_تموز يوليو_آب أغسطس_أيلول سبتمبر_تشرين الأول أكتوبر_تشرين الثاني نوفمبر_كانون الأول ديسمبر',
    ),
  },
  'ar-ma': {
    weekdays: names('الأحد_الإتنين_الثلاثاء_الأربعاء_الخميس_الجمعة_السبت'),
    weekdaysShort: names('احد_اتنين_ثلاثاء_اربعاء_خميس_جمعة_سبت'),
    week: { dow: 6, doy: 12 },
  },
  'ar-sa': { week: { dow: 6, doy: 12 } },
  bg: {
    monthsShort: names('янр_фев_мар_апр_май_юни_юли_авг_сеп_окт_ное_дек'),
    relativeTime: { dd: '%d дни' },
  },
  bn: {
    months: names('জানুয়ারী_ফেবুয়ারী_মার্চ_এপ্রিল_মে_জুন_জুলাই_অগাস্ট_সেপ্টেম্বর_অক্টোবর_নভেম্বর_ডিসেম্বর'),
    monthsShort: names('জানু_ফেব_মার্চ_এপর_মে_জুন_জুল_অগ_সেপ্ট_অক্টো_নভ_ডিসেম্'),
    weekdays: names('রবিবার_সোমবার_মঙ্গলবার_বুধবার_বৃহস্পত্তিবার_শুক্রবার_শনিবার'),
    weekdaysShort: names('রবি_সোম_মঙ্গল_বুধ_বৃহস্পত্তি_শুক্র_শনি'),
    weekdaysMin: names('রব_সম_মঙ্গ_বু_ব্রিহ_শু_শনি'),
  },
  bo: {
    monthsShort: names(
      'ཟླ་བ་དང་པོ_ཟླ་བ་གཉིས་པ_ཟླ་བ་གསུམ་པ_ཟླ་བ་བཞི་པ_ཟླ་བ་ལྔ་པ_ཟླ་བ་དྲུག་པ_ཟླ་བ་བདུན་པ_ཟླ་བ་བརྒྱད་པ_ཟླ་བ་དགུ་པ_ཟླ་བ་བཅུ་པ_ཟླ་བ་བཅུ་གཅིག་པ_ཟླ་བ་བཅུ་གཉིས་པ',
    ),
    weekdaysMin: names('ཉི་མ་_ཟླ་བ་_མིག་དམར་_ལྷག་པ་_ཕུར་བུ_པ་སངས་_སྤེན་པ་'),
  },
  br: {
    ...AM_PM,
    months: names("Genver_C'hwevrer_Meurzh_Ebrel_Mae_Mezheven_Gouere_Eost_Gwengolo_Here_Du_Kerzu"),
    monthsShort: names("Gen_C'hwe_Meu_Ebr_Mae_Eve_Gou_Eos_Gwe_Her_Du_Ker"),
    weekdays: names("Sul_Lun_Meurzh_Merc'her_Yaou_Gwener_Sadorn"),
    longDateFormat: {
      LT: 'h[e]mm A',
      LTS: 'h[e]mm:ss A',
      LLL: 'D [a viz] MMMM YYYY h[e]mm A',
      LLLL: 'dddd, D [a viz] MMMM YYYY h[e]mm A',
    },
    relativeTime: { past: "%s 'zo" },
  },
  bs: {
    longDateFormat: { L: 'DD. MM. YYYY' },
    relativeTime: {
      m: (_, bare) => (bare ? 'jedna minuta' : 'jedne minute'),
      h: (_, bare) => (bare ? 'jedan sat' : 'jednog sata'),
    },
  },
  ca: {
    months: names(
      'gener_febrer_març_abril_maig_juny_juliol_agost_setembre_octubre_novembre_desembre',
    ),
    monthsShort: names('gen._febr._mar._abr._mai._jun._jul._ag._set._oct._nov._des.'),
    weekdaysMin: names('Dg_Dl_Dt_Dc_Dj_Dv_Ds'),
    longDateFormat: {
      LL: 'D MMMM YYYY',
      LLL: 'D MMMM YYYY H:mm',
      LLLL: 'dddd D MMMM YYYY H:mm',
      lll: 'D MMM YYYY H:mm',
      llll: 'ddd D MMM YYYY H:mm',
    },
    relativeTime: { future: 'en %s' },
  },
  cs: {
    months: names(
      'leden_únor_březen_duben_květen_červen_červenec_srpen_září_říjen_listopad_prosinec',
    ),
    longDateFormat: { l: 'D.M.YYYY' },
  },
  cy: { ...LOOSE },
  da: { longDateFormat: { L: 'DD/MM/YYYY', LLLL: 'dddd [d.] D. MMMM YYYY HH:mm' } },
  de: { monthsShort: names('Jan._Febr._Mrz._Apr._Mai_Jun._Jul._Aug._Sept._Okt._Nov._Dez.') },
  'de-at': { monthsShort: names('Jän._Febr._Mrz._Apr._Mai_Jun._Jul._Aug._Sept._Okt._Nov._Dez.') },
  dv: { isPM: () => false },
  'en-au': { week: { dow: 1, doy: 4 } },
  'en-ca': {
    longDateFormat: {
      LL: 'D MMMM, YYYY',
      LLL: 'D MMMM, YYYY h:mm A',
      LLLL: 'dddd, D MMMM, YYYY h:mm A',
    },
  },
  'en-ie': { longDateFormat: { L: 'DD-MM-YYYY' } },
  eo: {
    monthsShort: names('jan_feb_mar_apr_maj_jun_jul_aŭg_sep_okt_nov_dec'),
    weekdays: names('Dimanĉo_Lundo_Mardo_Merkredo_Ĵaŭdo_Vendredo_Sabato'),
    weekdaysShort: names('Dim_Lun_Mard_Merk_Ĵaŭ_Ven_Sab'),
    weekdaysMin: names('Di_Lu_Ma_Me_Ĵa_Ve_Sa'),
    longDateFormat: {
      LL: 'D[-an de] MMMM, YYYY',
      LLL: 'D[-an de] MMMM, YYYY HH:mm',
      LLLL: 'dddd, [la] D[-an de] MMMM, YYYY HH:mm',
    },
    relativeTime: {
      future: 'je %s',
      s: 'sekundoj',
      m: 'minuto',
      h: 'horo',
      d: 'tago',
      M: 'monato',
      y: 'jaro',
    },
  },
  fo: { relativeTime: { m: 'ein minutt', M: 'ein mánaði' } },
  fr: { weekdaysMin: names('Di_Lu_Ma_Me_Je_Ve_Sa'), ordinal: (n) => (n === 1 ? '1er' : String(n)) },
  'fr-ca': {
    weekdaysMin: names('Di_Lu_Ma_Me_Je_Ve_Sa'),
    ordinal: (n) => (n === 1 ? '1er' : `${String(n)}e`),
  },
  'fr-ch': {
    weekdaysMin: names('Di_Lu_Ma_Me_Je_Ve_Sa'),
    ordinal: (n) => (n === 1 ? '1er' : `${String(n)}e`),
  },
  gl: {
    months: names(
      'Xaneiro_Febreiro_Marzo_Abril_Maio_Xuño_Xullo_Agosto_Setembro_Outubro_Novembro_Decembro',
    ),
    monthsShort: names('Xan._Feb._Mar._Abr._Mai._Xuñ._Xul._Ago._Set._Out._Nov._Dec.'),
    weekdays: names('Domingo_Luns_Martes_Mércores_Xoves_Venres_Sábado'),
    weekdaysShort: names('Dom._Lun._Mar._Mér._Xov._Ven._Sáb.'),
    weekdaysMin: names('Do_Lu_Ma_Mé_Xo_Ve_Sá'),
    longDateFormat: { LL: 'D MMMM YYYY', LLL: 'D MMMM YYYY H:mm', LLLL: 'dddd D MMMM YYYY H:mm' },
    week: { dow: 1, doy: 7 },
    relativeTime: { future: (s) => (s === 'uns segundos' ? 'nuns segundos' : `en ${s}`) },
  },
  he: { ...AM_PM },
  hi: { months: names('जनवरी_फ़रवरी_मार्च_अप्रैल_मई_जून_जुलाई_अगस्त_सितम्बर_अक्टूबर_नवम्बर_दिसम्बर') },
  hr: {
    ...LOOSE,
    longDateFormat: {
      L: 'DD. MM. YYYY',
      LL: 'D. MMMM YYYY',
      LLL: 'D. MMMM YYYY H:mm',
      LLLL: 'dddd, D. MMMM YYYY H:mm',
    },
  },
  hu: {
    monthsShort: names('jan_feb_márc_ápr_máj_jún_júl_aug_szept_okt_nov_dec'),
    week: { dow: 1, doy: 7 },
  },
  id: {
    monthsShort: names('Jan_Feb_Mar_Apr_Mei_Jun_Jul_Ags_Sep_Okt_Nov_Des'),
    week: { dow: 1, doy: 7 },
  },
  is: { longDateFormat: { L: 'DD/MM/YYYY' } },
  it: {
    weekdays: names('Domenica_Lunedì_Martedì_Mercoledì_Giovedì_Venerdì_Sabato'),
    weekdaysShort: names('Dom_Lun_Mar_Mer_Gio_Ven_Sab'),
    weekdaysMin: names('Do_Lu_Ma_Me_Gi_Ve_Sa'),
    longDateFormat: { LLLL: 'dddd, D MMMM YYYY HH:mm' },
    relativeTime: { future: (s) => (/^\d/.test(s) ? `tra ${s}` : `in ${s}`) },
  },
  ja: {
    longDateFormat: {
      LT: 'Ah時m分',
      LTS: 'Ah時m分s秒',
      LLL: 'YYYY年M月D日Ah時m分',
      LLLL: 'YYYY年M月D日Ah時m分 dddd',
      l: 'YYYY/M/D',
      lll: 'YYYY年M月D日Ah時m分',
      llll: 'YYYY年M月D日Ah時m分 ddd',
    },
    ordinal: String,
  },
  ka: {
    months: {
      standalone: names(
        'იანვარი_თებერვალი_მარტი_აპრილი_მაისი_ივნისი_ივლისი_აგვისტო_სექტემბერი_ოქტომბერი_ნოემბერი_დეკემბერი',
      ),
      format: names(
        'იანვარს_თებერვალს_მარტს_აპრილის_მაისს_ივნისს_ივლისს_აგვისტს_სექტემბერს_ოქტომბერს_ნოემბერს_დეკემბერს',
      ),
    },
    longDateFormat: {
      LT: 'h:mm A',
      LTS: 'h:mm:ss A',
      L: 'DD/MM/YYYY',
      LLL: 'D MMMM YYYY h:mm A',
      LLLL: 'dddd, D MMMM YYYY h:mm A',
    },
  },
  kk: {
    months: names(
      'Қаңтар_Ақпан_Наурыз_Сәуір_Мамыр_Маусым_Шілде_Тамыз_Қыркүйек_Қазан_Қараша_Желтоқсан',
    ),
    monthsShort: names('Қаң_Ақп_Нау_Сәу_Мам_Мау_Шіл_Там_Қыр_Қаз_Қар_Жел'),
    weekdays: names('Жексенбі_Дүйсенбі_Сейсенбі_Сәрсенбі_Бейсенбі_Жұма_Сенбі'),
    weekdaysShort: names('Жек_Дүй_Сей_Сәр_Бей_Жұм_Сен'),
    weekdaysMin: names('Жк_Дй_Сй_Ср_Бй_Жм_Сн'),
  },
  km: {
    ...AM_PM,
    months: names('មករា_កុម្ភៈ_មិនា_មេសា_ឧសភា_មិថុនា_កក្កដា_សីហា_កញ្ញា_តុលា_វិច្ឆិកា_ធ្នូ'),
    monthsShort: names('មករា_កុម្ភៈ_មិនា_មេសា_ឧសភា_មិថុនា_កក្កដា_សីហា_កញ្ញា_តុលា_វិច្ឆិកា_ធ្នូ'),
    weekdaysShort: names('អាទិត្យ_ច័ន្ទ_អង្គារ_ពុធ_ព្រហស្បតិ៍_សុក្រ_សៅរ៍'),
    weekdaysMin: names('អាទិត្យ_ច័ន្ទ_អង្គារ_ពុធ_ព្រហស្បតិ៍_សុក្រ_សៅរ៍'),
    ordinal: String,
    postformat: String,
    preparse: String,
  },
  ko: {
    longDateFormat: {
      LT: 'A h시 m분',
      LTS: 'A h시 m분 s초',
      L: 'YYYY.MM.DD',
      LLL: 'YYYY년 MMMM D일 A h시 m분',
      LLLL: 'YYYY년 MMMM D일 dddd A h시 m분',
      l: 'YYYY.M.D',
      ll: 'YYYY년 MMM D일',
      lll: 'YYYY년 MMM D일 A h시 m분',
      llll: 'YYYY년 MMM D일 ddd A h시 m분',
    },
    relativeTime: { s: '몇초', m: '일분', h: '한시간', M: '한달', y: '일년' },
    ordinal: (n) => `${String(n)}일`,
  },
  lt: {
    months: {
      format: names(
        'sausio_vasario_kovo_balandžio_gegužės_birželio_liepos_rugpjūčio_rugsėjo_spalio_lapkričio_gruodžio',
      ),
      standalone: names(
        'sausis_vasaris_kovas_balandis_gegužė_birželis_liepa_rugpjūtis_rugsėjis_spalis_lapkritis_gruodis',
      ),
      isFormat: /D[oD]?(\[[^[\]]*\]|\s+)+MMMM?/,
    },
  },
  me: { longDateFormat: { L: 'DD. MM. YYYY' } },
  mk: {
    relativeTime: { future: 'после %s', m: 'минута', h: 'час', d: 'ден', M: 'месец', y: 'година' },
  },
  mr: {
    meridiem: (h) => (h < 4 || h >= 20 ? 'रात्री' : h < 10 ? 'सकाळी' : h < 17 ? 'दुपारी' : 'सायंकाळी'),
  },
  nb: {
    monthsShort: names('jan._feb._mars_april_mai_juni_juli_aug._sep._okt._nov._des.'),
    relativeTime: { past: 'for %s siden', h: 'en time', d: 'en dag', M: 'en måned' },
  },
  nl: { weekdaysMin: names('Zo_Ma_Di_Wo_Do_Vr_Za') },
  nn: {
    monthsShort: names('jan_feb_mar_apr_mai_jun_jul_aug_sep_okt_nov_des'),
    weekdaysShort: names('sun_mån_tys_ons_tor_fre_lau'),
    weekdaysMin: names('su_må_ty_on_to_fr_lø'),
    relativeTime: { past: 'for %s sidan' },
  },
  pl: { weekdaysShort: names('nie_pon_wt_śr_czw_pt_sb') },
  pt: {
    months: names(
      'Janeiro_Fevereiro_Março_Abril_Maio_Junho_Julho_Agosto_Setembro_Outubro_Novembro_Dezembro',
    ),
    monthsShort: names('Jan_Fev_Mar_Abr_Mai_Jun_Jul_Ago_Set_Out_Nov_Dez'),
    weekdays: names(
      'Domingo_Segunda-Feira_Terça-Feira_Quarta-Feira_Quinta-Feira_Sexta-Feira_Sábado',
    ),
    weekdaysMin: names('Dom_2ª_3ª_4ª_5ª_6ª_Sáb'),
  },
  'pt-br': {
    months: names(
      'Janeiro_Fevereiro_Março_Abril_Maio_Junho_Julho_Agosto_Setembro_Outubro_Novembro_Dezembro',
    ),
    monthsShort: names('Jan_Fev_Mar_Abr_Mai_Jun_Jul_Ago_Set_Out_Nov_Dez'),
    weekdays: names(
      'Domingo_Segunda-Feira_Terça-Feira_Quarta-Feira_Quinta-Feira_Sexta-Feira_Sábado',
    ),
    weekdaysShort: names('Dom_Seg_Ter_Qua_Qui_Sex_Sáb'),
    weekdaysMin: names('Dom_2ª_3ª_4ª_5ª_6ª_Sáb'),
    relativeTime: { past: '%s atrás' },
  },
  ro: { monthsShort: names('ian._febr._mart._apr._mai_iun._iul._aug._sept._oct._nov._dec.') },
  ru: {
    months: {
      format: names(
        'Января_Февраля_Марта_Апреля_Мая_Июня_Июля_Августа_Сентября_Октября_Ноября_Декабря',
      ),
      standalone: names(
        'Январь_Февраль_Март_Апрель_Май_Июнь_Июль_Август_Сентябрь_Октябрь_Ноябрь_Декабрь',
      ),
    },
    monthsShort: {
      format: names('янв_фев_мар_апр_мая_июня_июля_авг_сен_окт_ноя_дек'),
      standalone: names('янв_фев_март_апр_май_июнь_июль_авг_сен_окт_ноя_дек'),
    },
    weekdays: {
      standalone: names('Воскресенье_Понедельник_Вторник_Среда_Четверг_Пятница_Суббота'),
      format: names('Воскресенье_Понедельник_Вторник_Среду_Четверг_Пятницу_Субботу'),
      isFormat: /\[ ?[Вв] ?(?:прошлую|следующую|эту)? ?\] ?dddd/,
    },
    weekdaysShort: names('Вс_Пн_Вт_Ср_Чт_Пт_Сб'),
    weekdaysMin: names('Вс_Пн_Вт_Ср_Чт_Пт_Сб'),
    longDateFormat: {
      LT: 'HH:mm',
      LTS: 'HH:mm:ss',
      LLL: 'D MMMM YYYY г., HH:mm',
      LLLL: 'dddd, D MMMM YYYY г., HH:mm',
    },
    week: { dow: 1, doy: 7 },
  },
  si: { ...LATIN },
  sr: {
    longDateFormat: {
      L: 'DD. MM. YYYY',
      LL: 'D. MMMM YYYY',
      LLL: 'D. MMMM YYYY H:mm',
      LLLL: 'dddd, D. MMMM YYYY H:mm',
    },
    relativeTime: {
      d: 'dan',
      M: 'mesec',
      y: 'godinu',
      mm: counted('minut_minute_minuta'),
      hh: counted('sat_sata_sati'),
      dd: counted('dan_dana_dana'),
      MM: counted('mesec_meseca_meseci'),
      yy: counted('godina_godine_godina'),
      m: (_, bare) => (bare ? 'jedan minut' : 'jedne minute'),
      h: (_, bare) => (bare ? 'jedan sat' : 'jednog sata'),
    },
  },
  'sr-cyrl': {
    longDateFormat: {
      L: 'DD. MM. YYYY',
      LL: 'D. MMMM YYYY',
      LLL: 'D. MMMM YYYY H:mm',
      LLLL: 'dddd, D. MMMM YYYY H:mm',
    },
    relativeTime: {
      d: 'дан',
      M: 'месец',
      y: 'годину',
      mm: counted('минут_минуте_минута'),
      hh: counted('сат_сата_сати'),
      dd: counted('дан_дана_дана'),
      MM: counted('месец_месеца_месеци'),
      yy: counted('година_године_година'),
      m: (_, bare) => (bare ? 'један минут' : 'једне минуте'),
      h: (_, bare) => (bare ? 'један сат' : 'једног сата'),
    },
  },
  sv: {
    weekdaysShort: names('sön_mån_tis_ons_tor_fre_lör'),
    longDateFormat: { LLL: 'D MMMM YYYY HH:mm', LLLL: 'dddd D MMMM YYYY HH:mm' },
    ordinal: (n) => `${String(n)}${/(^|[^1])[12]$/.test(String(n)) ? 'a' : 'e'}`,
  },
  sw: {
    longDateFormat: { LT: 'HH:mm' },
    relativeTime: {
      past: 'tokea %s',
      m: 'dakika moja',
      mm: 'dakika %d',
      h: 'saa limoja',
      hh: 'masaa %d',
      d: 'siku moja',
      dd: 'masiku %d',
      M: 'mwezi mmoja',
      MM: 'miezi %d',
      y: 'mwaka mmoja',
      yy: 'miaka %d',
    },
  },
  te: {
    months: names('జనవరి_ఫిబ్రవరి_మార్చి_ఏప్రిల్_మే_జూన్_జూలై_ఆగస్టు_సెప్టెంబర్_అక్టోబర్_నవంబర్_డిసెంబర్'),
    monthsShort: names('జన._ఫిబ్ర._మార్చి_ఏప్రి._మే_జూన్_జూలై_ఆగ._సెప్._అక్టో._నవ._డిసె.'),
  },
  th: {
    monthsShort: names('มกรา_กุมภา_มีนา_เมษา_พฤษภา_มิถุนา_กรกฎา_สิงหา_กันยา_ตุลา_พฤศจิกา_ธันวา'),
    longDateFormat: {
      LT: 'H นาฬิกา m นาที',
      LTS: 'H นาฬิกา m นาที s วินาที',
      L: 'YYYY/MM/DD',
      LLL: 'D MMMM YYYY เวลา H นาฬิกา m นาที',
      LLLL: 'วันddddที่ D MMMM YYYY เวลา H นาฬิกา m นาที',
    },
  },
  tlh: { ...LOOSE },
  tr: {
    ...AM_PM,
    weekdaysShort: names('Paz_Pts_Sal_Çar_Per_Cum_Cts'),
    weekdaysParseExact: true,
    ordinal: (n) => turkish.ordinal(n, 'DDD'),
  },
  tzl: { ...LATIN },
  uk: {
    week: { dow: 1, doy: 7 },
    weekdays: (day: Moment, format) => ukrainian.weekdays(day, format).replace('ʼ', '’'),
  },
  uz: { relativeTime: { past: 'Бир неча %s олдин' } },
  vi: {
    ...LOOSE,
    ...AM_PM,
    monthsShort: names('Th01_Th02_Th03_Th04_Th05_Th06_Th07_Th08_Th09_Th10_Th11_Th12'),
  },
  'zh-cn': {
    longDateFormat: {
      LT: 'Ah点mm分',
      LTS: 'Ah点m分s秒',
      L: 'YYYY-MM-DD',
      LL: 'YYYY年MMMD日',
      LLL: 'YYYY年MMMD日Ah点mm分',
      LLLL: 'YYYY年MMMD日ddddAh点mm分',
      l: 'YYYY-MM-DD',
      ll: 'YYYY年MMMD日',
      lll: 'YYYY年MMMD日Ah点mm分',
      llll: 'YYYY年MMMD日ddddAh点mm分',
    },
    relativeTime: { future: '%s内' },
  },
  'zh-tw': {
    longDateFormat: {
      LT: 'Ah點mm分',
      LTS: 'Ah點m分s秒',
      L: 'YYYY年MMMD日',
      LL: 'YYYY年MMMD日',
      LLL: 'YYYY年MMMD日Ah點mm分',
      LLLL: 'YYYY年MMMD日ddddAh點mm分',
      l: 'YYYY年MMMD日',
      ll: 'YYYY年MMMD日',
      lll: 'YYYY年MMMD日Ah點mm分',
      llll: 'YYYY年MMMD日ddddAh點mm分',
    },
    relativeTime: {
      future: '%s內',
      m: '一分鐘',
      mm: '%d分鐘',
      h: '一小時',
      hh: '%d小時',
      d: '一天',
      dd: '%d天',
      M: '一個月',
      MM: '%d個月',
      y: '一年',
      yy: '%d年',
    },
    meridiem: (h, m) => {
      const at = h * 100 + m
      return at < 900
        ? '早上'
        : at < 1130
          ? '上午'
          : at < 1230
            ? '中午'
            : at < 1800
              ? '下午'
              : '晚上'
    },
  },
}

for (const [name, changes] of Object.entries(CHANGED)) {
  moment.updateLocale(name, changes as unknown as LocaleSpecification)
}
// Each change also makes its language the default.
moment.locale('en')

// The locale a name gives: itself, or without its last parts the first Airtable
// has, if any. No name is English.
export function localeNamed(name: string): string | undefined {
  if (name === '') return 'en'
  const parts = name.toLowerCase().replaceAll('_', '-').split('-')
  while (parts.length > 0 && !KNOWN.has(parts.join('-'))) parts.pop()
  return parts.length > 0 ? parts.join('-') : undefined
}
