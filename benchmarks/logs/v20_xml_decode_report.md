# 真机 TIA Portal V20 XML 逆向解码与红队体检实测报告

- **实测时间**: 2026-12-06T05:53:00.409Z
- **编译结果**: **0E / 0W**
- **导出块**: DB_ShowcaseIO、FC_HelperCalc、FB_DecodeShowcase_LAD、Main
- **FB_DecodeShowcase_LAD 解码**: 4 段，`unfoldedParts=0`
- **Main (OB1) 解码**: 2 段，`unfoldedParts=0`（含 FB/FC Call 实参绑定）

## 解码伪 SCL 实测输出（FB_DecodeShowcase_LAD）

```scl
// Network 1: Network 1: 定时器 TON 与保持定时器 TONR
#tonDelay(IN := #enCmd, PT := #delayTime); (* TON[Time] UId=29 *)
#tonDone := #tonDelay.Q; (* UId=31 *)
#tonrHold(IN := #enCmd, R := ?, PT := #delayTime); (* TONR[Time] UId=33 *)
#tonrDone := #tonrHold.Q; (* UId=35 *)

// Network 2: Network 2: 计数器 CTU / CTD / CTUD
#ctuInst(CU := (#pulseIn AND R_EDGE(mem := #statEdge)), R := #rstCmd, PV := Int#10, CV => #cntCtu); (* CTU[Int] UId=42 *)
#ctuDone := #ctuInst.Q; (* UId=44 *)
#ctdInst(CD := #downCmd, LD := #ldCmd, PV := Int#5, CV => #cntCtd); (* CTD[Int] UId=46 *)
#ctdDone := #ctdInst.Q; (* UId=48 *)
#ctudInst(CU := #pulseIn, CD := ?, R := #rstCmd, LD := #ldCmd, PV := Int#8, CV => #cntCtud, QD => #ctudDown); (* CTUD[Int] UId=50 *)
#ctudUp := #ctudInst.QU; (* UId=52 *)

// Network 3: Network 3: 模拟量定标 Normalize + Scale_X 与 Convert
#tmpNorm := NORM_X(MIN := 0, VALUE := #rawVal, MAX := 27648); (* Normalize[Int->Real] UId=32 *)
#scaledOut := SCALE_X(MIN := 0.0, VALUE := #tmpNorm, MAX := 100.0); (* Scale_X[Real->Real] UId=33 *)
IF #enCmd THEN #tmpRealA := CONVERT(IN := #valA); END_IF; (* Convert[Int->Real] UId=35 *)

// Network 4: Network 4: Add/Sub/Mul/Div、比较器、Move 与 SR
#tmpAdd := (#valA + #valB); (* Add[Int] UId=45 *)
#tmpSub := (#tmpAdd - 1); (* Sub[Int] UId=46 *)
#tmpMul := (#tmpSub * 2); (* Mul[Int] UId=47 *)
#mathOut := (#tmpMul / 2); (* Div[Int] UId=48 *)
#tmpCmpOk := ((#valA >= 0) AND (#valB <= 100)); (* UId=51 *)
IF #enCmd THEN #statLatch := TRUE; END_IF; IF #rstCmd THEN #statLatch := FALSE; END_IF; (* SR UId=53 *)
#latchOut := #statLatch; (* UId=54 *)
IF #enCmd THEN #ioCount := #mathOut; END_IF; (* Move UId=56 *)
```

## 解码伪 SCL 实测输出（Main）

```scl
// Network 1: Network 1: 调用 FB_DecodeShowcase_LAD 实例
IF "DB_ShowcaseIO".bEn THEN "IDB_DecodeShowcase"(enCmd := "DB_ShowcaseIO".bEn, pulseIn := "DB_ShowcaseIO".bPulse, downCmd := "DB_ShowcaseIO".bDown, rstCmd := "DB_ShowcaseIO".bRst, ldCmd := "DB_ShowcaseIO".bLd, rawVal := "DB_ShowcaseIO".iRaw, valA := "DB_ShowcaseIO".iValA, valB := "DB_ShowcaseIO".iValB, delayTime := "DB_ShowcaseIO".tDelay, tonDone => "DB_ShowcaseIO".bTonQ, tonrDone => "DB_ShowcaseIO".bTonrQ, ctuDone => "DB_ShowcaseIO".bCtuQ, ctdDone => "DB_ShowcaseIO".bCtdQ, ctudUp => "DB_ShowcaseIO".bCtudQu, ctudDown => "DB_ShowcaseIO".bCtudQd, cntCtu => "DB_ShowcaseIO".iCntCtu, cntCtd => "DB_ShowcaseIO".iCntCtd, cntCtud => "DB_ShowcaseIO".iCntCtud, scaledOut => "DB_ShowcaseIO".rScaled, mathOut => "DB_ShowcaseIO".iMath, latchOut => "DB_ShowcaseIO".bLatch, ioCount := "DB_ShowcaseIO".iCountIO); END_IF; (* Call FB "FB_DecodeShowcase_LAD" UId=45 *)

// Network 2: Network 2: 调用 FC_HelperCalc 算术函数
IF "DB_ShowcaseIO".bEn THEN "FC_HelperCalc"(inA := "DB_ShowcaseIO".iValA, inB := "DB_ShowcaseIO".iValB, outSum => "DB_ShowcaseIO".iHelperOut); END_IF; (* Call FC "FC_HelperCalc" UId=26 *)
```

# 存量 PLC 工程离线红队体检报告

- **扫描文件数**: 4（跳过 0）
- **识别程序块**: 4 个
- **综合风险等级**: **LOW**（Error=0, Warning=0, Info=0）

## 1. 程序块结构与调用摘要

| 块名 | 类型 | 语言 | 内存布局 | 网络数 | 调用下游 | 被调用方 |
|---|---|---|---|---|---|---|
| DB_ShowcaseIO | GlobalDB | DB | Optimized | 0 | - | - |
| FB_DecodeShowcase_LAD | FB | LAD | Optimized | 4 | - | Main |
| FC_HelperCalc | FC | SCL | Optimized | 1 | - | Main |
| Main | OB | LAD | Optimized | 2 | FB_DecodeShowcase_LAD, FC_HelperCalc | - |

## 2. 符号读写交叉核查

- **只写未读符号**: 13 个（DB_ShowcaseIO.bTonQ, DB_ShowcaseIO.bTonrQ, DB_ShowcaseIO.bCtuQ, DB_ShowcaseIO.bCtdQ, DB_ShowcaseIO.bCtudQu, DB_ShowcaseIO.bCtudQd, DB_ShowcaseIO.iCntCtu, DB_ShowcaseIO.iCntCtd）
- **只读未写符号**: 9 个（DB_ShowcaseIO.bEn, DB_ShowcaseIO.bPulse, DB_ShowcaseIO.bDown, DB_ShowcaseIO.bRst, DB_ShowcaseIO.bLd, DB_ShowcaseIO.iRaw, DB_ShowcaseIO.iValA, DB_ShowcaseIO.iValB）

## 3. 分级隐患与红队审查发现

- 未检出静态安全或结构性隐患。
