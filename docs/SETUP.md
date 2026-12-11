# הגדרת שירות הקטלוג — מה צריך להגדיר כדי שהכל יעבוד

מסמך זה מרכז את **כל** ההגדרות הנדרשות כדי שהקטלוג יעבוד מקצה לקצה: מסד הנתונים,
הפריסה של ה-API לקריאה (Vercel), ושירות הסנכרון שרץ על השרת הביתי. צד האפליקציה
מתועד בריפו של האפליקציה — [`marketing-app`](https://github.com/idolago94/marketing-app).

## מפת הרכיבים

```
שרת ביתי: sync-service                          ← סנכרון: scrape Cerberus → parse → write
   │  (דלתות כל שעה, רשימת סניפים וסנכרון מלא כל לילה)
   ▼
Postgres (קטלוג v2)                             ← האחסון
   ▲
   │  GET /api/products/*, /api/v2/products/*  (x-api-key)
השירות הזה (Vercel)                             ← קריאה בלבד
   ▲
Expo app                                        ← הצרכן: חיפוש והשוואת מחירים
```

הפריסה ב-Vercel היא לקריאה בלבד: אין בה endpoints של סנכרון, אין cron ואין סוד
כתיבה. הקטלוג הישן (v1, MongoDB) עדיין מוגש, אבל שום דבר כבר לא כותב אליו.

> **מה השתנה:** הסנכרון רץ פעם דרך `/api/sync/*` ב-Vercel, שהופעל מ-workflow של
> GitHub Actions. הוא עבר לשירות הסנכרון (`sync-service/`) שעל השרת הביתי, וה-endpoints
> וה-workflow הוסרו.

---

## 1. MongoDB Atlas

1. צור חשבון ב-[mongodb.com/atlas](https://www.mongodb.com/atlas) וצור **Cluster**
   (שכבת **M0** החינמית מספיקה — הקטלוג ~50MB).
2. **Database Access** → צור משתמש DB עם סיסמה (הרשאת `readWrite`).
3. **Network Access** → הוסף כתובות IP שמורשות להתחבר. Vercel לא מפרסמת טווח IP
   קבוע בתוכניות הרגילות, ולכן בפועל מגדירים `0.0.0.0/0` (גישה מכל מקום) —
   האבטחה מסתמכת על סיסמת ה-DB החזקה ועל ה-`MONGODB_URI` הסודי. (בתוכנית Vercel
   עם Static IP אפשר לצמצם לטווח ספציפי.)
4. **Connect → Drivers** → העתק את מחרוזת החיבור (SRV), למשל:
   ```
   mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
   ```
5. בחר שם מסד נתונים, למשל `catalog` (ישמש כ-`MONGODB_DB`).

> אין צורך ליצור collections או אינדקסים ידנית — `lib/mongo.ts` יוצר את
> האינדקסים אוטומטית בריצה הראשונה.

---

## 2. פריסה על Vercel

הריפו הזה **הוא** השירות, כך שאין צורך להגדיר Root Directory.

1. ייבא את הריפו ב-[vercel.com/new](https://vercel.com/new) (או `vercel link`
   מהתיקייה הזו).
2. **Settings → Environment Variables** — הגדר:

   | משתנה | ערך |
   |---|---|
   | `MONGODB_URI` | מחרוזת החיבור משלב 1 |
   | `MONGODB_DB` | `catalog` (או השם שבחרת) |
   | `CATALOG_API_KEY` | מחרוזת אקראית ארוכה — האפליקציה שולחת אותה ב-`x-api-key` |
   | `DATABASE_URL` | מחרוזת חיבור **pooled** ל-Postgres (קטלוג v2) |

   ליצירת מחרוזת אקראית: `openssl rand -hex 32`.
3. פרוס (`vercel --prod`, או פשוט push ל-`main` אחרי הייבוא). שמור את כתובת
   ה-production, למשל `https://israeli-supermarkets-api.vercel.app` — נזדקק לה בשלב 4.

---

## 3. שירות הסנכרון (השרת הביתי)

הסנכרון רץ ב-[`sync-service/`](../sync-service/README.md), על מכונה שפועלת כל הזמן.
התקנה, שלב אחרי שלב: [`sync-service/SETUP.md`](../sync-service/SETUP.md).

- **תזמון:** דלתות כל שעה, ורשימת סניפים וסנכרון מלא כל לילה. התזמונים מוגדרים
  בדשבורד של השירות (http://localhost:4100 על השרת).
- **הרצה ידנית:** מהדשבורד.
- **דיווח תקלות:** כל ריצה שנגמרת `partial` או `failed` נפתחת כ-issue בריפו עם
  התווית `sync-failure`. אותה תקלה שחוזרת מתווספת כתגובה ל-issue הפתוח. צריך
  להגדיר `SYNC_ISSUES_GITHUB_TOKEN` ו-`SYNC_ISSUES_GITHUB_REPO` ב-`.env` של השירות.

---

## 4. האפליקציה (Expo)

בריפו של האפליקציה, הוסף ל-`.env`:

```
EXPO_PUBLIC_CATALOG_API_BASE=https://israeli-supermarkets-api.vercel.app
EXPO_PUBLIC_CATALOG_API_KEY=<אותו-ערך-כמו-CATALOG_API_KEY-ב-Vercel>
```

`lib/products.ts` קורא אותם ושולח את המפתח ב-`x-api-key` בכל בקשה. בנה מחדש את
האפליקציה (או `expo start -c` לניקוי cache).

---

## 5. הזרעה ראשונית ובדיקה

לאחר ההתקנה, הפעל סנכרון מלא פעם אחת מהדשבורד של שירות הסנכרון.

בדיקות שפיות:

```bash
# קריאה כמו שהאפליקציה עושה (צריך להחזיר מוצרים):
curl -H "x-api-key: <CATALOG_API_KEY>" \
  "https://israeli-supermarkets-api.vercel.app/api/products/search?q=חלב"

# בלי מפתח → 401:
curl -i "https://israeli-supermarkets-api.vercel.app/api/products/search?q=חלב"
```

באפליקציה: הקלד שם מוצר במודל "הוסף פריט" — אמורות להופיע הצעות עם מחירים.

---

## 6. מסך האדמין — עריכת מחלקות מוצרים

לצד ה-API, השירות מגיש מסך ניהול סטטי בכתובת **`/admin.html`**:

```
https://israeli-supermarkets-api.vercel.app/admin.html
```

המסך מציג את **כל** המוצרים בקטלוג עם **כל** המידע שנשמר (ברקוד, שם, מותג,
גודל, שדות מדידה, ומחירים לכל רשת כולל מחיר-ליחידת-מידה והאם מותרת הנחה),
ומאפשר לשייך לכל מוצר **מספר מחלקות** (`departments`) — לבחור ממחלקות קיימות
בדרופדאון או להוסיף מחלקה חדשה — ולשמור.

- **התחברות:** הדבק בשדה העליון את `CATALOG_API_KEY` (אותו מפתח שהאפליקציה
  משתמשת בו). הוא נשמר ב-`localStorage` של הדפדפן, כך שלא צריך להזין שוב.
- **עיון וחיפוש:** השאר את שדה החיפוש ריק ולחץ "טען" לעיון בכל הקטלוג עם
  "טען עוד", או הקלד שם מוצר (2+ תווים) לחיפוש ממוקד.
- **פילטרים:** אפשר לצמצם את הרשימה לפי **מחלקה** (כולל "ללא מחלקה"), לפי
  **סופר** (רשת), ולפי **שקיל** (נמכר במשקל / לא).
- **שמירה:** עריכת המחלקות נשלחת כ-`PATCH /api/products/:barcode` עם
  `{ departments: [...] }`. הוספת שבב לכל מחלקה, ולחיצה על ה-× מסירה. המחלקות
  **אינן** קיימות בקבצי המקור, ולכן הן שורדות כל סנכרון מחדש — הסנכרון לעולם
  לא דורס אותן.

> **הערה על אבטחה:** עדכון המחלקות מוגן באותו `CATALOG_API_KEY` של הקריאות (שכבר
> משובץ באפליקציה). אם חשוב לכם שכתיבות יהיו מוגבלות יותר, צריך להוסיף ל-PATCH
> סוד נפרד.

---

## 7. טבלת סיכום סודות (מי צריך להתאים למי)

| סוד | Vercel | שירות הסנכרון (`sync-service/.env`) | App (`.env`) | חייב להתאים? |
|---|:---:|:---:|:---:|---|
| `MONGODB_URI` | ✅ | | | — |
| `MONGODB_DB` | ✅ | | | — |
| `DATABASE_URL` | ✅ | ✅ `SYNC_DATABASE_URL` | | אותו מסד נתונים |
| `CATALOG_API_KEY` | ✅ `CATALOG_API_KEY` | | ✅ `EXPO_PUBLIC_CATALOG_API_KEY` | **כן** — Vercel ↔ App |
| `SYNC_ISSUES_GITHUB_TOKEN` | | ✅ | | — |
| כתובת ה-API | (זו כתובת הפריסה) | | ✅ `EXPO_PUBLIC_CATALOG_API_BASE` | אותה כתובת |

זוג ה"חייב להתאים" הוא נקודת הכשל הנפוצה ביותר. אם משהו מחזיר 401 — תבדוק
אותו קודם.

---

## 8. פתרון תקלות

| תסמין | סיבה סבירה |
|---|---|
| `/api/products/*` מחזיר 401 | `EXPO_PUBLIC_CATALOG_API_KEY` (app) ≠ `CATALOG_API_KEY` (Vercel) |
| שגיאת חיבור ל-Mongo בלוגים | `MONGODB_URI` שגוי, או ה-IP לא ב-Network Access |
| הקטלוג ריק אחרי סנכרון | הסנכרון עוד לא רץ — הרץ הזרעה ידנית (שלב 5), ובדוק את הדשבורד של שירות הסנכרון |
| מחירים לא מתעדכנים | שירות הסנכרון לא רץ — `npm run doctor` ב-`sync-service/` על השרת |
| נפתח issue עם התווית `sync-failure` | כשל בסנכרון — ה-issue מפרט שלב, רשת, סניף, קובץ, שגיאה וקישור ללוגים |
| האפליקציה לא מוצאת מוצרים | לא בנית מחדש אחרי עדכון `.env`, או `EXPO_PUBLIC_CATALOG_API_BASE` שגוי |

היכן לראות לוגים:
- **Vercel:** Dashboard → Project → Deployments → Functions / Logs.
- **שירות הסנכרון:** הדשבורד (http://localhost:4100 על השרת), או `data/service.log`.
