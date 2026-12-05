const express=require('express');
const User=require('../models/User');
const SmsLog=require('../models/SmsLog');
const {requireAuth,requireRole}=require('../middleware/auth');
const {sendSMS}=require('../utils/sms');
const router=express.Router();
router.use(requireAuth,requireRole('manager'));
router.get('/audience',async(req,res)=>{try{const students=await User.find({role:'student',status:'approved',phone:{$exists:true,$ne:''}}).select('name phone email instrument level').sort({name:1});res.json({students});}catch(e){res.status(500).json({error:'Could not load SMS audience.'});}});
router.post('/send',async(req,res)=>{try{
 const message=String(req.body.message||'').trim(),ids=req.body.recipientIds;
 if(!message)return res.status(400).json({error:'Enter an SMS message.'});
 if(message.length>1000)return res.status(400).json({error:'Message must be 1,000 characters or fewer.'});
 if(!Array.isArray(ids)||!ids.length||ids.length>1000)return res.status(400).json({error:'Select between 1 and 1,000 students.'});
 const users=await User.find({_id:{$in:ids},role:'student',status:'approved',phone:{$exists:true,$ne:''}}).select('name phone');
 const phones=[...new Set(users.map(u=>String(u.phone).trim()).filter(Boolean))];
 if(!phones.length)return res.status(400).json({error:'No approved students with phone numbers were selected.'});
 const result=await sendSMS(phones,message),failed=!!(result?.error||result?.skipped);
 const log=await SmsLog.create({sentBy:req.user._id,message,recipientCount:phones.length,recipientPhones:phones,recipientNames:users.map(u=>u.name),status:failed?'failed':'submitted',providerResponse:failed?(result.error||'Mnotify API key is not configured'):JSON.stringify(result).slice(0,2000)});
 if(failed)return res.status(502).json({error:result.error||'SMS is not configured. Check Mnotify settings.',logId:log._id});
 res.json({message:'SMS request submitted to Mnotify. Delivery confirmation may take time.',submitted:phones.length,logId:log._id});
}catch(e){res.status(500).json({error:'Could not submit SMS. Please try again.'});}});
router.get('/history',async(req,res)=>{try{const logs=await SmsLog.find().sort({createdAt:-1}).limit(50).populate('sentBy','name email').select('-recipientPhones -providerResponse');res.json(logs);}catch(e){res.status(500).json({error:'Could not load SMS history.'});}});
router.delete('/history/:id',async(req,res)=>{try{
 const log=await SmsLog.findById(req.params.id);
 if(!log)return res.status(404).json({error:'SMS history record not found.'});
 await log.deleteOne();
 res.json({message:'SMS history record deleted.'});
}catch(e){res.status(500).json({error:'Could not delete this SMS history record.'});}});
module.exports=router;