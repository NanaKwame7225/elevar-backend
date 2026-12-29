const express = require('express');
const mongoose = require('mongoose');
const { requireAuth, requireRole } = require('../middleware/auth');
const User = require('../models/User');
const { LessonSession, Attendance, FeeRecord } = require('../models/Operations');
const router = express.Router();
router.use(requireAuth, requireRole('manager'));

function validId(id){ return mongoose.Types.ObjectId.isValid(String(id || '')); }
function feeStatus(f){ const due=Number(f.amountDue||0), paid=Number(f.amountPaid||0); return paid>=due?'paid':paid>0?'partial':'unpaid'; }

router.get('/sessions', async(req,res)=>{
 try{const rows=await LessonSession.find().sort({startAt:1}).limit(500).populate('trainerId','name instrument').populate('studentIds','name instrument level');res.json(rows);}
 catch(e){res.status(500).json({error:'Could not load lesson schedule.'});}
});
router.post('/sessions', async(req,res)=>{
 try{
  const {title,instrument,level,trainerId,studentIds,startAt,endAt,location,notes}=req.body;
  if(!title||!instrument||!validId(trainerId)||!startAt||!endAt||new Date(endAt)<=new Date(startAt))return res.status(400).json({error:'Enter a title, instrument, trainer and valid start/end times.'});
  const trainer=await User.findOne({_id:trainerId,role:'trainer',status:'approved'});
  if(!trainer)return res.status(400).json({error:'Choose an approved trainer.'});
  const ids=Array.isArray(studentIds)?studentIds.filter(validId):[];
  const count=await User.countDocuments({_id:{$in:ids},role:'student',status:'approved'});
  if(count!==ids.length)return res.status(400).json({error:'One or more selected students are not approved student accounts.'});
  const row=await LessonSession.create({title,instrument,level,trainerId,studentIds:ids,startAt,endAt,location,notes,createdBy:req.user._id});
  res.status(201).json(await row.populate([{path:'trainerId',select:'name instrument'},{path:'studentIds',select:'name instrument level'}]));
 }catch(e){res.status(400).json({error:'Could not create lesson session.'});}
});
router.patch('/sessions/:id', async(req,res)=>{
 try{if(!validId(req.params.id))return res.status(400).json({error:'Invalid session id.'});const row=await LessonSession.findById(req.params.id);if(!row)return res.status(404).json({error:'Session not found.'});
  for(const k of ['title','instrument','level','location','notes','status'])if(req.body[k]!==undefined)row[k]=req.body[k];
  if(req.body.startAt)row.startAt=new Date(req.body.startAt);if(req.body.endAt)row.endAt=new Date(req.body.endAt);
  if(row.endAt<=row.startAt)return res.status(400).json({error:'End time must be after start time.'});
  await row.save();res.json(row);
 }catch(e){res.status(400).json({error:'Could not update session.'});}
});
router.get('/attendance', async(req,res)=>{
 try{const rows=await Attendance.find().sort({updatedAt:-1}).limit(1000).populate('studentId','name phone instrument').populate('sessionId','title startAt instrument');res.json(rows);}
 catch(e){res.status(500).json({error:'Could not load attendance.'});}
});
router.post('/attendance', async(req,res)=>{
 try{const {sessionId,studentId,status,notes}=req.body;if(!validId(sessionId)||!validId(studentId)||!['present','late','absent','excused'].includes(status))return res.status(400).json({error:'Choose a valid lesson, student and attendance status.'});
  const session=await LessonSession.findById(sessionId);if(!session)return res.status(404).json({error:'Lesson session not found.'});
  if(!session.studentIds.some(id=>String(id)===String(studentId)))return res.status(400).json({error:'Student is not assigned to this lesson session.'});
  const row=await Attendance.findOneAndUpdate({sessionId,studentId},{status,notes:String(notes||'').slice(0,500),recordedBy:req.user._id},{new:true,upsert:true,runValidators:true});
  res.json(row);
 }catch(e){res.status(400).json({error:'Could not save attendance.'});}
});
router.get('/fees', async(req,res)=>{
 try{const rows=await FeeRecord.find().sort({createdAt:-1}).limit(1000).populate('studentId','name phone email');res.json(rows.map(x=>({...x.toJSON(),paymentStatus:feeStatus(x)})));}
 catch(e){res.status(500).json({error:'Could not load fee records.'});}
});
router.post('/fees', async(req,res)=>{
 try{const {studentId,description,amountDue,amountPaid,dueDate,paymentMethod,paymentReference,notes}=req.body;
  if(!validId(studentId)||!description||!Number.isFinite(Number(amountDue))||Number(amountDue)<0||!Number.isFinite(Number(amountPaid||0))||Number(amountPaid||0)<0||Number(amountPaid||0)>Number(amountDue))return res.status(400).json({error:'Enter a valid student, description and fee amounts.'});
  const student=await User.findOne({_id:studentId,role:'student'});if(!student)return res.status(404).json({error:'Student not found.'});
  const row=await FeeRecord.create({studentId,description,amountDue:Number(amountDue),amountPaid:Number(amountPaid||0),dueDate:dueDate||null,paymentMethod:paymentMethod||'',paymentReference:paymentReference||'',notes:notes||'',recordedBy:req.user._id});
  res.status(201).json(await row.populate('studentId','name phone email'));
 }catch(e){res.status(400).json({error:'Could not create fee record.'});}
});
router.patch('/fees/:id', async(req,res)=>{
 try{if(!validId(req.params.id))return res.status(400).json({error:'Invalid fee record id.'});const row=await FeeRecord.findById(req.params.id);if(!row)return res.status(404).json({error:'Fee record not found.'});
  if(req.body.amountPaid!==undefined){const paid=Number(req.body.amountPaid);if(!Number.isFinite(paid)||paid<0||paid>row.amountDue)return res.status(400).json({error:'Amount paid must be between zero and the amount due.'});row.amountPaid=paid;}
  for(const k of ['paymentMethod','paymentReference','notes'])if(req.body[k]!==undefined)row[k]=String(req.body[k]).slice(0,k==='notes'?500:160);
  await row.save();res.json({...row.toJSON(),paymentStatus:feeStatus(row)});
 }catch(e){res.status(400).json({error:'Could not update payment record.'});}
});
router.get('/reports', async(req,res)=>{
 try{
  const [students,trainers,sessions,attendance,fees]=await Promise.all([
   User.countDocuments({role:'student'}),User.countDocuments({role:'trainer',status:'approved'}),
   LessonSession.countDocuments({status:'scheduled'}),Attendance.aggregate([{$group:{_id:'$status',count:{$sum:1}}}]),
   FeeRecord.aggregate([{$group:{_id:null,totalDue:{$sum:'$amountDue'},totalPaid:{$sum:'$amountPaid'},records:{$sum:1}}}])
  ]);
  const f=fees[0]||{totalDue:0,totalPaid:0,records:0};
  res.json({students,approvedTrainers:trainers,scheduledLessons:sessions,attendance:Object.fromEntries(attendance.map(x=>[x._id,x.count])),fees:{totalDue:f.totalDue,totalPaid:f.totalPaid,balance:Math.max(0,f.totalDue-f.totalPaid),records:f.records},generatedAt:new Date().toISOString()});
 }catch(e){res.status(500).json({error:'Could not generate academy report.'});}
});
module.exports=router;
