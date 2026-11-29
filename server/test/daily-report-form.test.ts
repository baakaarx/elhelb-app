import test from 'node:test';
import assert from 'node:assert/strict';
import { reportDateValid, hasIncompleteVisit } from '../../mobile/src/dailyReportValidation.js';
import type { DailyVisitInput } from '../../mobile/src/types.js';
const blank:DailyVisitInput={customerName:'',governorate:'',district:'',village:'',phone:'',areaFeddan:null,crops:'',recommendations:'',outcome:''};

test('invalid calendar dates never reach the weekday renderer or report submission',()=>{
 const today='2026-11-02';
 for(const invalid of ['2025-13-01','2025-00-01','2025-02-29','2025-04-31','2026-11-03']) assert.equal(reportDateValid(invalid,today),false,invalid);
 assert.equal(reportDateValid('٢٠٢٤-٠٢-٢٩',today),true);
});

test('a visit with typed details but no valid customer is not silently discarded',()=>{
 assert.equal(hasIncompleteVisit([blank]),false);
 assert.equal(hasIncompleteVisit([{...blank,customerName:'م'}]),true);
 assert.equal(hasIncompleteVisit([{...blank,recommendations:'توصية مهمة'}]),true);
 assert.equal(hasIncompleteVisit([{...blank,areaFeddan:0}]),true);
 assert.equal(hasIncompleteVisit([{...blank,customerName:'عميل',outcome:'تم'}]),false);
});
