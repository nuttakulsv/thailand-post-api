# thailand-post-api

[![ci](https://github.com/nuttakulsv/thailand-post-api/actions/workflows/ci.yml/badge.svg)](https://github.com/nuttakulsv/thailand-post-api/actions/workflows/ci.yml)
[English](README.en.md)

เช็กสถานะพัสดุไปรษณีย์ไทยจากโค้ดของคุณ ผ่าน API ทางการ ใช้ได้กับ TypeScript, JavaScript, Go และ Java มีเซิร์ฟเวอร์จำลองให้ลองได้ก่อนขอ API key

```ts
import { ThailandPost } from 'thailand-post-api';

const post = new ThailandPost({ apiKey: process.env.THAILAND_POST_KEY! });
const { items, quota } = await post.track(['RC338848854TH', 'ED852942182TH']);

const latest = items['RC338848854TH'].at(-1);
latest?.phase;        // 'delivered'
latest?.description;  // 'นำจ่ายสำเร็จ'
latest?.at;           // Date ปี ค.ศ.
latest?.receiver;     // ชื่อผู้รับ
quota;                // { used: 2, limit: 1500 }
```

## สิ่งที่ไม่ต้องเขียนเอง

- ขอ token ให้ จำไว้จนใกล้หมดอายุ และขอใหม่เองถ้าโดนยกเลิกก่อน
- ชะลอการเรียกให้ เพราะไปรษณีย์ไทยบล็อก 30 วินาทีถ้าเรียกเกิน 15 ครั้งใน 3 วินาที
- แปลงวันที่ `19/07/2562 18:12:26+07:00` เป็นเวลาที่ใช้ได้จริง รวมวันที่ 29 กุมภาพันธ์ของปี พ.ศ.
- จับกรณีโควตาหมด ซึ่ง API อาจตอบมาเป็น HTTP 200
- แปลรหัสสถานะเป็น `phase` ที่เอาไปเขียนเงื่อนไขต่อได้
- ตรวจกุญแจของ webhook

## ติดตั้ง

**TypeScript / JavaScript** ต้องใช้ Node 20 ขึ้นไป

```sh
npm install github:nuttakulsv/thailand-post-api
```

**Go**

```sh
go get github.com/nuttakulsv/thailand-post-api/go@latest
```

```go
post := thailandpost.New(os.Getenv("THAILAND_POST_KEY"))
items, quota, err := post.Track(ctx, thailandpost.Thai, "RC338848854TH")
if errors.Is(err, thailandpost.ErrOverQuota) { /* โควตาหมด หรือเรียกถี่ไป */ }
```

**Java** 17 ขึ้นไป ผ่าน [JitPack](https://jitpack.io)

```xml
<repository><id>jitpack.io</id><url>https://jitpack.io</url></repository>

<dependency>
  <groupId>com.github.nuttakulsv</groupId>
  <artifactId>thailand-post-api</artifactId>
  <version>v1.0.0</version>
</dependency>
```

```java
var post = new ThailandPost(System.getenv("THAILAND_POST_KEY"));
var events = post.track("RC338848854TH").items().get("RC338848854TH");
```

## ลองโดยยังไม่มี key

```sh
git clone https://github.com/nuttakulsv/thailand-post-api && cd thailand-post-api
npm install && npm run mock
```

แล้วชี้มาที่เครื่องตัวเอง key ใส่อะไรก็ได้ ยกเว้น `bad-key` ที่จะโดนปฏิเสธ

```ts
new ThailandPost({ apiKey: 'dev', baseUrl: 'http://localhost:9500' });
```

ตัวเลขหลักที่ 8 ของบาร์โค้ดกำหนดว่าพัสดุไปถึงไหนแล้ว

| หลักที่ 8 | ตัวอย่าง | ผล |
|---|---|---|
| 0 | `EB000000005TH` | ยังไม่มีในระบบ |
| 1 | `EB000000014TH` | รับฝากแล้ว |
| 2 | `EB000000028TH` | กำลังขนส่ง |
| 3 | `EB000000031TH` | กำลังนำจ่าย |
| 5 | `EB000000059TH` | นำจ่ายไม่สำเร็จ |
| 4, 6 ถึง 9 | `EB000000045TH` | ถึงผู้รับแล้ว |

## ขอ API key

สมัครที่ [track.thailandpost.co.th](https://track.thailandpost.co.th) แล้วเปิดหน้า [dashboard](https://track.thailandpost.co.th/dashboard) เพื่อสร้าง key เก็บไว้ฝั่งเซิร์ฟเวอร์เท่านั้น อย่าใส่ในหน้าเว็บหรือแอปมือถือ

## ให้ไปรษณีย์ไทยแจ้งเราเอง

เหมาะกว่าการวนถามสถานะ เพราะประหยัดโควตา ลงทะเบียน URL กับ key ของ webhook ในหน้า dashboard แล้ว

```ts
await post.subscribe(['RC338848854TH']);
```

ฝั่งรับ ตรวจ key ก่อนอ่านทุกครั้ง

```ts
import { createServer } from 'node:http';
import { readWebhook } from 'thailand-post-api';

createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 1_000_000) return res.writeHead(413).end(); // กันคนส่งข้อมูลก้อนใหญ่มาให้แรมเต็ม
  }
  try {
    const events = await readWebhook(req.headers.authorization, body, process.env.WEBHOOK_KEY!);
    for (const e of events) console.log(e.barcode, e.phase, e.detail);
    res.end();
  } catch {
    res.writeHead(401).end();
  }
}).listen(3000);
```

ทดสอบกับของจำลองได้ด้วย `WEBHOOK=http://localhost:3000 WEBHOOK_KEY=secret npm run mock`

Go ใช้ `thailandpost.ReadWebhook(r, key)` และ Java ใช้ `ThailandPost.readWebhook(header, body, key)`

## สถานะ

| `phase` | รหัสของไปรษณีย์ไทย | ความหมาย |
|---|---|---|
| `accepted` | 1xx | รับฝากแล้ว |
| `in_transit` | 2xx | อยู่ระหว่างขนส่ง |
| `out_for_delivery` | 3xx | อยู่ระหว่างนำจ่าย |
| `failed_attempt` | 401 | นำจ่ายไม่สำเร็จ |
| `delivered` | 501 | นำจ่ายสำเร็จ |
| `unknown` | อื่น ๆ | ดูใน `code` และ `description` |

## ข้อผิดพลาด

| TypeScript | Go | Java | เกิดเมื่อ |
|---|---|---|---|
| `invalid_input` | `ErrInvalidInput` | `INVALID_INPUT` | ข้อมูลที่ส่งมาผิด ยังไม่ได้เรียก API |
| `unauthorized` | `ErrUnauthorized` | `UNAUTHORIZED` | key ผิด |
| `over_quota` | `ErrOverQuota` | `OVER_QUOTA` | โควตาวันนี้หมด หรือโดนบล็อกเพราะเรียกถี่ |
| `rejected` | `ErrRejected` | `REJECTED` | ไปรษณีย์ไทยไม่รับคำขอ อ่านเหตุผลในข้อความ |
| `unreachable` | `ErrUnreachable` | `UNREACHABLE` | ต่อไม่ได้ หรือเซิร์ฟเวอร์เขามีปัญหา ลองใหม่ได้ |

## ควรรู้

- ขอได้ครั้งละไม่เกิน 1,000 บาร์โค้ด แต่ละเลขใช้โควตา 1 หน่วย ใบเสร็จขอได้ครั้งละ 10 ใบ
- `isBarcode()` ตรวจเลขตรวจสอบได้โดยไม่ต้องเรียก API เหมาะใส่ในฟอร์ม แต่ `track()` ไม่ได้ห้ามเลขที่ไม่ผ่าน เผื่อพัสดุแบบพิเศษ
- สร้าง client ตัวเดียวแล้วใช้ร่วมกันทั้งโปรแกรม เพราะการชะลอการเรียกนับแยกตาม client ถ้ารันหลายเครื่องด้วย key เดียวกันต้องคุมรวมเอง
- ชื่อผู้รับและลายเซ็นเป็นข้อมูลส่วนบุคคล เก็บเท่าที่จำเป็น
- เขียนตามคู่มือทางการ ทดสอบกับเซิร์ฟเวอร์จำลอง และเช็กกับเซิร์ฟเวอร์จริงด้วย key ปลอมทุกสัปดาห์ว่า API ยังอยู่ที่เดิม ยังไม่ได้ลองกับ key จริง ถ้าเจออะไรไม่ตรง เปิด issue ได้เลย

โครงการนี้ไม่ได้เกี่ยวข้องกับบริษัท ไปรษณีย์ไทย จำกัด

## ที่เกี่ยวข้อง

[thaid](https://github.com/nuttakulsv/thaid) ล็อกอินด้วย ThaID ·
[thailand-map](https://github.com/nuttakulsv/thailand-map) แผนที่ประเทศไทย ·
[thai-lottery-api](https://github.com/nuttakulsv/thai-lottery-api) ผลสลากกินแบ่ง

MIT
