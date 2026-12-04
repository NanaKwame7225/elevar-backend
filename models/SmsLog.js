const mongoose=require('mongoose');
const schema=new mongoose.Schema({
sentBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},
message:{type:String,required:true,maxlength:1000},recipientCount:{type:Number,required:true},
recipientPhones:[String],recipientNames:[String],status:{type:String,enum:['submitted','failed'],required:true},
providerResponse:{type:String,default:''},createdAt:{type:Date,default:Date.now}
});
module.exports=mongoose.model('SmsLog',schema);