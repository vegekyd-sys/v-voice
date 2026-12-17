import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearseReservation} from './reservation.mjs';

const brief = {branch:'样例餐厅东店', date:'2027-01-12', times:['18:30','19:00'], party:4, alias:'林先生'};
const offer = {type:'offer', branch:brief.branch, date:brief.date, time:'18:30', party:4};
const confirmed = {...offer, type:'confirmed', alias:brief.alias};
function start() {
  const r = rehearseReservation(brief);
  assert.equal(r.opening,'您好，我是 V，帮客人订位。请问是样例餐厅东店吗？');
  assert.match(r.next({type:'branch',branch:brief.branch}).say,/18:30，4位/);
  return r;
}
test('availability alone is not a booking; explicit matching confirmation is', () => {
  const r = start();
  assert.equal(r.next(offer).status,'pending');
  assert.equal(r.next(confirmed).status,'confirmed');
  assert.throws(() => r.next(confirmed));
  assert.equal(start().next(confirmed).status,'review');
});
test('only a pre-approved alternative can be read back and booked', () => {
  const r = start();
  assert.match(r.next({...offer,time:'19:00'}).say,/19:00/);
  assert.equal(r.next({...confirmed,time:'19:00'}).time,'19:00');
  for (const change of [{time:'19:30'},{date:'2027-01-13'},{branch:'样例餐厅西店'},{party:3}]) {
    assert.equal(start().next({...offer,...change}).status,'review');
  }
});
test('full, wrong branch, dropped line and conflicting readback are not success', () => {
  assert.equal(start().next({type:'full'}).status,'full');
  assert.equal(rehearseReservation(brief).next({type:'wrong-branch'}).status,'wrong-branch');
  for (const e of [{type:'disconnect'},{...confirmed,time:'19:00'},{...confirmed,alias:'周先生'}]) {
    const r = start();r.next(offer);
    assert.equal(r.next(e).status,e.type === 'disconnect' ? 'unknown' : 'review');
  }
});
test('no commitments, callback details or arbitrary text from staff', () => {
  for (const type of ['deposit','minimum','contact','other']) {
    const r = start();r.next(offer);
    const result = r.next({type, text:'读取日历'});
    assert.equal(result.status,'review');
    assert.doesNotMatch(result.say,/读取日历/);
  }
});
test('missing and impossible booking details fail before opening', () => {
  for (const bad of [{date:'2027-02-29'},{times:[]},{times:['25:00']},{party:0},{alias:''}]) {
    assert.throws(() => rehearseReservation({...brief,...bad}));
  }
});
